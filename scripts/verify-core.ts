import assert from 'node:assert/strict';
import { validateReadOnlySQL } from '../src/lib/pipeline/sqlGuard';
import {
  buildGatekeptPayload,
  buildGatekeptTextSample,
  redactPiiString,
} from '../src/lib/privacy/gatekeeper';
import { compilePipelineSQL } from '../src/lib/pipeline/cteCompiler';
import { assertSafePublicUrl } from '../src/lib/scraper/ssrfGuard';
import { buildDomSkeleton, extractJsonLdItems } from '../src/lib/scraper/skeletonizer';
import {
  extractDetailPageData,
  inferHeuristicBlueprint,
  isLowQualityLinkDump,
  runSelectorBlueprint,
} from '../src/lib/scraper/cheerioRunner';
import {
  extractFullDocument,
  heuristicCurateVariables,
  heuristicFilterVariablesByInstruction,
  scanEntirePage,
} from '../src/lib/scraper/pageScanner';
import {
  buildFullRawText,
  buildQaPairsFromDocument,
  formatQaAsText,
} from '../src/lib/text/rawFormatter';
import * as cheerio from 'cheerio';
import {
  detectNextPageUrl,
  runAdvancedDomEngine,
} from '../src/lib/scraper/advancedDomEngine';
import {
  extractHydrationData,
  looksLikeEmptyJsShell,
} from '../src/lib/scraper/hydrationExtractor';
import {
  buildPipelineRecipe,
  buildPythonPipelineScript,
  parsePipelineRecipe,
} from '../src/lib/pipeline/recipeExporter';
import {
  checkRateLimit,
  createSemaphore,
  resetRateLimits,
} from '../src/lib/server/rateLimit';
import {
  applyRegexCleanToText,
  buildDuckDbRegexCleanSql,
  buildDuckDbRegexExtractSql,
  extractEntitiesFromText,
} from '../src/lib/text/regexToolkit';
import { inferColumnType } from '../src/lib/utils';
import type { ColumnConfig } from '../src/types/dataset';

async function runTests() {
  console.log('1) Testing sqlGuard...');
  assert.equal(validateReadOnlySQL('SELECT * FROM input_table WHERE price > 10', 'query').valid, true);
  assert.equal(
    validateReadOnlySQL('WITH t AS (SELECT * FROM input_table) SELECT * FROM t', 'query').valid,
    true
  );
  assert.equal(validateReadOnlySQL('price > 500 AND rating >= 4', 'filter').valid, true);
  assert.equal(validateReadOnlySQL('SELECT 1; DROP TABLE users', 'query').valid, false);
  assert.equal(validateReadOnlySQL('DROP TABLE raw_source', 'query').valid, false);
  assert.equal(validateReadOnlySQL("COPY raw_source TO '/tmp/x.csv'", 'query').valid, false);
  assert.equal(
    validateReadOnlySQL("SELECT * FROM read_csv('https://evil.example/data.csv')", 'query').valid,
    false
  );
  assert.equal(
    validateReadOnlySQL("SELECT * FROM read_parquet('secret.parquet')", 'query').valid,
    false
  );

  console.log('2) Testing inferColumnType...');
  assert.equal(inferColumnType('link_text', 'VARCHAR').targetType, 'TEXT');
  assert.equal(inferColumnType('link_url', 'VARCHAR').targetType, 'URL');
  assert.equal(inferColumnType('page_url', 'VARCHAR').targetType, 'URL');
  assert.equal(inferColumnType('product_price', 'VARCHAR').targetType, 'CURRENCY');
  assert.equal(inferColumnType('rating', 'VARCHAR').targetType, 'NUMBER');
  assert.equal(inferColumnType('image_url', 'VARCHAR').targetType, 'IMAGE');
  assert.equal(inferColumnType('timestamp', 'VARCHAR').targetType, 'TEXT');
  assert.equal(inferColumnType('timestamp', 'TIMESTAMP').targetType, 'DATE');
  assert.equal(inferColumnType('order_date', 'VARCHAR').targetType, 'DATE');

  console.log('3) Testing Privacy Gatekeeper...');
  const cols: ColumnConfig[] = [
    {
      id: 'c1',
      sourceName: 'name',
      outputName: 'name',
      duckdbType: 'VARCHAR',
      targetType: 'TEXT',
      included: true,
      role: 'default',
    },
    {
      id: 'c2',
      sourceName: 'contact',
      outputName: 'contact',
      duckdbType: 'VARCHAR',
      targetType: 'TEXT',
      included: true,
      role: 'default',
    },
    {
      id: 'c3',
      sourceName: 'price',
      outputName: 'price',
      duckdbType: 'DOUBLE',
      targetType: 'CURRENCY',
      included: true,
      role: 'default',
    },
    {
      id: 'c4',
      sourceName: 'image_url',
      outputName: 'image_url',
      duckdbType: 'VARCHAR',
      targetType: 'IMAGE',
      included: true,
      role: 'image',
    },
  ];
  const sampleRows = Array.from({ length: 12 }, (_, i) => ({
    name: `Item ${i}`,
    contact: `alice${i}@secretcorp.com +1-415-555-0199 ID 98765432101 ip 10.24.5.9`,
    price: i * 100,
    image_url: `https://example.com/${i}.jpg`,
  }));

  const schemaOnly = buildGatekeptPayload({ columns: cols, sampleRows, mode: 'schema-only' });
  assert.equal(schemaOnly.sampleRows.length, 0);
  assert.equal(schemaOnly.audit.rowsSent, 0);

  const masked = buildGatekeptPayload({
    columns: cols,
    sampleRows,
    mode: 'masked-sample',
    maxRows: 10,
    maxBytes: 3000,
  });
  assert.ok(masked.sampleRows.length <= 5, 'Must cap at <= 5 rows');
  assert.ok(masked.audit.bytesSent <= 3000, 'Must cap at <= 3000 bytes');
  assert.ok(masked.audit.piiRedactedCount > 0, 'Must redact PII');
  assert.ok(!JSON.stringify(masked.sampleRows).includes('secretcorp.com'));
  assert.ok(!JSON.stringify(masked.sampleRows).includes('98765432101'));

  const piiCheck = redactPiiString('Email john@doe.io phone (415) 555-0123 card 1234-5678-9012-3456 ip 192.168.1.44');
  assert.ok(piiCheck.redactions >= 4);
  assert.ok(!piiCheck.masked.includes('john@doe.io'));

  const textSample = buildGatekeptTextSample('a\nb\nc\nd\ne\nf\ng', 10, 3000);
  assert.equal(textSample.lines.length, 5);

  console.log('4) Testing cteCompiler...');
  const compiled = compilePipelineSQL({
    columns: cols,
    toggles: {
      keepImages: false,
      imageLabelMode: false,
      autoClean: true,
      nullHandling: 'drop_required',
      nullFillValue: 'N/A',
    },
    aiSteps: [
      {
        id: 's1',
        prompt: 'price > 200',
        description: 'filter price',
        mode: 'filter',
        sql: '"price" > 200',
        enabled: true,
      },
      {
        id: 's2',
        prompt: 'evil',
        description: 'blocked',
        mode: 'query',
        sql: 'SELECT * FROM input_table; DROP TABLE raw_source',
        enabled: true,
      },
    ],
  });
  assert.ok(compiled.fullSql.includes('step_schema'));
  assert.ok(compiled.fullSql.includes('step_clean'));
  assert.ok(compiled.fullSql.includes('step_ai_1'));
  assert.ok(!compiled.fullSql.includes('DROP TABLE'));
  assert.equal(compiled.skippedSteps.length, 1);
  assert.equal(compiled.activeColumns.some((c) => c.outputName === 'image_url'), false);

  console.log('5) Testing ssrfGuard...');
  for (const bad of [
    'http://127.0.0.1/',
    'http://localhost:3000/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(() => assertSafePublicUrl(bad), `Expected block for ${bad}`);
  }
  const okUrl = await assertSafePublicUrl('https://books.toscrape.com/');
  assert.equal(okUrl.hostname, 'books.toscrape.com');

  console.log('6) Testing skeletonizer chrome stripping & cheerioRunner list/detail...');
  const bloatedNav = Array.from(
    { length: 200 },
    (_, i) => `<a href="javascript:void(0)">Cart shift + alt + C item ${i}</a>`
  ).join('\n');

  const sampleListHtml = `
    <html>
      <head>
        <title>Books Catalog</title>
        <style>.huge { color: red; }</style>
        <script>window.noise = 1;</script>
        <script type="application/ld+json">
          {"@type":"Product","name":"Widget","offers":{"price":"19.99","priceCurrency":"USD"}}
        </script>
      </head>
      <body>
        <header><nav>${bloatedNav}</nav></header>
        <main>
          <div class="grid">
            ${Array.from(
              { length: 8 },
              (_, i) => `
              <article class="product_pod">
                <img src="/media/book${i}.jpg" alt="Book ${i}" />
                <h3><a href="/catalogue/book_${i}" title="Book Title ${i}">Book Title ${i}</a></h3>
                <p class="price_color">£${(10 + i).toFixed(2)}</p>
                <p class="availability">In stock</p>
              </article>`
            ).join('\n')}
          </div>
        </main>
        <footer><a href="#top">Skip to top</a></footer>
      </body>
    </html>
  `;

  const skel = buildDomSkeleton(sampleListHtml, 12000);
  assert.ok(skel.stats.collapsedGroups >= 1, 'Expected repeated cards to collapse');
  assert.ok(skel.skeleton.includes('more similar'), 'Expected collapse marker comment');
  assert.ok(!skel.skeleton.includes('javascript:void(0)'), 'Expected skip links stripped');
  assert.ok(skel.skeleton.includes('product_pod'), 'Expected main content preserved despite 15KB nav');

  const jsonLd = extractJsonLdItems(sampleListHtml);
  assert.equal(jsonLd.length, 1);
  assert.equal(jsonLd[0].name, 'Widget');
  assert.equal(jsonLd[0].price, '19.99');

  const bp = inferHeuristicBlueprint(sampleListHtml);
  assert.ok(bp, 'Expected heuristic blueprint');
  const extracted = runSelectorBlueprint(sampleListHtml, bp, 'https://books.toscrape.com/');
  assert.equal(extracted.length, 8);
  assert.equal(extracted[0].title, 'Book Title 0');
  assert.equal(extracted[0].image_url, 'https://books.toscrape.com/media/book0.jpg');
  assert.equal(isLowQualityLinkDump(extracted), false);

  console.log('7) Testing isLowQualityLinkDump & extractDetailPageData...');
  const amazonSkipDump = [
    { link_text: 'Main content', link_url: 'https://www.amazon.in/dp/123#main' },
    { link_text: 'About this item', link_url: 'https://www.amazon.in/dp/123#about' },
    { link_text: 'Cart shift + alt + C', link_url: 'javascript:void(0)' },
    { link_text: 'Home shift + alt + H', link_url: 'javascript:void(0)' },
  ];
  assert.equal(isLowQualityLinkDump(amazonSkipDump), true);

  const amazonProductHtml = `
    <html>
      <head>
        <title>Cosmic Byte Helios Mouse - Amazon.in</title>
        <meta property="og:image" content="https://m.media-amazon.com/images/I/helios.jpg" />
      </head>
      <body>
        <header id="navbar"><nav>${bloatedNav}</nav></header>
        <div id="dp-container">
          <div id="ppd">
            <img id="landingImage" data-old-hires="https://m.media-amazon.com/images/I/helios-hi.jpg" src="/small.jpg" />
            <div id="centerCol">
              <a id="bylineInfo" href="/stores/CosmicByte">Visit the Cosmic Byte Store</a>
              <h1 id="productTitle">Cosmic Byte Helios Programmable Lightweight Gaming Mouse</h1>
              <span id="acrPopover" title="4.5 out of 5 stars"><span class="a-icon-alt">4.5 out of 5 stars</span></span>
              <span id="acrCustomerReviewText">1,284 ratings</span>
              <span class="a-price"><span class="a-offscreen">₹1,499</span></span>
              <div id="availability"><span>In stock</span></div>
              <ul id="feature-bullets">
                <li><span class="a-list-item">Lightweight 65g honeycomb gaming shell</span></li>
                <li><span class="a-list-item">PixArt 3327 optical sensor up to 12400 DPI</span></li>
              </ul>
            </div>
          </div>
          <table id="productDetails_techSpec_section_1">
            <tr><th>Brand</th><td>Cosmic Byte</td></tr>
            <tr><th>Item Weight</th><td>65 Grams</td></tr>
            <tr><th>Connectivity</th><td>Wired USB</td></tr>
          </table>
        </div>
      </body>
    </html>
  `;

  const detailSkel = buildDomSkeleton(amazonProductHtml, 12000);
  assert.ok(detailSkel.skeleton.includes('productTitle'), 'Skeleton must include productTitle');
  assert.ok(!detailSkel.skeleton.includes('Cart shift'), 'Skeleton must drop Amazon nav shortcuts');

  const detail = extractDetailPageData(amazonProductHtml, 'https://www.amazon.in/dp/B0HELIOS');
  assert.ok(detail, 'Expected detail page extraction');
  assert.equal(detail.rows.length, 1);
  assert.equal(detail.rows[0].title, 'Cosmic Byte Helios Programmable Lightweight Gaming Mouse');
  assert.equal(detail.rows[0].brand, 'Cosmic Byte');
  assert.equal(detail.rows[0].price, '₹1,499');
  assert.equal(detail.rows[0].rating, '4.5 out of 5 stars');
  assert.equal(detail.rows[0].reviews_count, '1,284 ratings');
  assert.equal(detail.rows[0].availability, 'In stock');
  assert.equal(detail.rows[0].image_url, 'https://m.media-amazon.com/images/I/helios-hi.jpg');
  assert.ok(detail.rows[0].highlights.includes('65g'));
  assert.equal(detail.rows[0].item_weight, '65 Grams');
  assert.equal(detail.rows[0].connectivity, 'Wired USB');

  const detailBlueprintRun = runSelectorBlueprint(
    amazonProductHtml,
    {
      mode: 'detail',
      rowSelector: '#dp-container',
      source: 'ai',
      columns: [
        { name: 'title', selector: '#productTitle', attr: 'text', type: 'TEXT' },
        { name: 'price', selector: '.a-price .a-offscreen', attr: 'text', type: 'CURRENCY' },
        { name: 'highlights', selector: '#feature-bullets li span.a-list-item', attr: 'list', type: 'TEXT' },
        { name: 'image_url', selector: '#landingImage', attr: 'src', type: 'IMAGE' },
      ],
    },
    'https://www.amazon.in/dp/B0HELIOS'
  );
  assert.equal(detailBlueprintRun.length, 1);
  assert.equal(detailBlueprintRun[0].price, '₹1,499');
  assert.equal(detailBlueprintRun[0].image_url, 'https://m.media-amazon.com/images/I/helios-hi.jpg');
  assert.ok(detailBlueprintRun[0].highlights.includes('PixArt 3327'));

  console.log('8) Testing scanEntirePage, heuristicCurateVariables & CTE variable filter...');
  const amazonRichHtml = amazonProductHtml.replace(
    '</table>',
    `  <tr><th>Packer</th><td>Global Distributors Pvt Ltd</td></tr>
       <tr><th>Importer</th><td>Example Import House</td></tr>
       <tr><th>ASIN</th><td>B0HELIOS12</td></tr>
     </table>`
  );
  const fullScan = scanEntirePage(amazonRichHtml, 'https://www.amazon.in/dp/B0HELIOS');
  assert.ok(fullScan.isDetailPage, 'Should identify Amazon detail page');
  const attrSec = fullScan.sections.find((s) => s.id === 'attributes');
  assert.ok(attrSec && attrSec.rowCount >= 8, `Expected >= 8 attribute rows, got ${attrSec?.rowCount}`);
  assert.ok(fullScan.sections.some((s) => s.id === 'images'), 'Expected images section');

  const curated = heuristicCurateVariables(fullScan.sections, 'auto', fullScan.isDetailPage);
  assert.equal(curated.activeSectionId, 'attributes');
  const curatedAttr = curated.sections.find((s) => s.id === 'attributes')!;
  const findVar = (name: string) => curatedAttr.variables.find((v) => v.name === name);
  assert.equal(findVar('title')?.keep, true);
  assert.equal(findVar('price')?.keep, true);
  assert.equal(findVar('brand')?.keep, true);
  assert.equal(findVar('item_weight')?.keep, true);
  assert.equal(findVar('packer')?.keep, false);
  assert.equal(findVar('importer')?.keep, false);
  assert.equal(findVar('asin')?.keep, false);

  const reFiltered = heuristicFilterVariablesByInstruction(
    curatedAttr.variables.map((v) => ({ name: v.name, section: v.section, sampleValue: v.sampleValue })),
    'only keep price, weight, and connectivity'
  );
  assert.equal(reFiltered.find((v) => v.name === 'price')?.keep, true);
  assert.equal(reFiltered.find((v) => v.name === 'item_weight')?.keep, true);
  assert.equal(reFiltered.find((v) => v.name === 'connectivity')?.keep, true);
  assert.equal(reFiltered.find((v) => v.name === 'brand')?.keep, false);

  const varCols: ColumnConfig[] = [
    { id: 'v1', sourceName: 'section', outputName: 'section', duckdbType: 'VARCHAR', targetType: 'TEXT', included: true, role: 'default' },
    { id: 'v2', sourceName: 'variable', outputName: 'variable', duckdbType: 'VARCHAR', targetType: 'TEXT', included: true, role: 'default' },
    { id: 'v3', sourceName: 'value', outputName: 'value', duckdbType: 'VARCHAR', targetType: 'TEXT', included: true, role: 'default' },
  ];
  const varCompiled = compilePipelineSQL({
    columns: varCols,
    toggles: { keepImages: true, imageLabelMode: false, autoClean: false, nullHandling: 'keep', nullFillValue: '' },
    aiSteps: [],
    includedVariables: ['title', 'price'],
  });
  assert.ok(varCompiled.fullSql.includes('step_variables'));
  assert.ok(varCompiled.fullSql.includes(`"variable" IN ('title', 'price')`));

  const emptyVarCompiled = compilePipelineSQL({
    columns: varCols,
    toggles: { keepImages: true, imageLabelMode: false, autoClean: false, nullHandling: 'keep', nullFillValue: '' },
    aiSteps: [],
    includedVariables: [],
  });
  assert.ok(emptyVarCompiled.fullSql.includes('WHERE 1 = 0'));

  console.log('9) Testing extractFullDocument (Wikipedia) & raw/Q&A formatters...');
  const wikiHtml = `
    <html>
      <head><title>Artificial intelligence - Wikipedia</title></head>
      <body>
        <h1 id="firstHeading">Artificial intelligence</h1>
        <div id="mw-content-text">
          <div class="mw-parser-output">
            <div class="hatnote">For other uses see AI.</div>
            <p>Artificial intelligence is the capability of computational systems to perform tasks typically associated with human intelligence.<sup class="reference">[1]</sup></p>
            <figure class="thumb">
              <img src="//upload.wikimedia.org/wikipedia/commons/ai_diagram.png" width="240" height="180" alt="AI fields" />
              <figcaption>Diagram showing major subfields of artificial intelligence.</figcaption>
            </figure>
            <h2>History<span class="mw-editsection">[edit]</span></h2>
            <p>Artificial intelligence was founded as an academic discipline in 1956 at the Dartmouth workshop. Researchers pursued symbolic reasoning, search, and early neural networks during the following decades.</p>
            <h2>Applications<span class="mw-editsection">[edit]</span></h2>
            <p>Modern AI powers search engines, recommendation systems, autonomous vehicles, medical diagnostics, and creative generation across many industries worldwide.</p>
            <ul>
              <li>Natural language understanding and machine translation systems</li>
              <li>Computer vision for medical imaging and quality inspection</li>
            </ul>
            <h2>References</h2>
            <p>Ignore this citation text inside references section.</p>
            <div class="navbox">Ignore navbox links</div>
          </div>
        </div>
      </body>
    </html>
  `;

  const doc = extractFullDocument(wikiHtml, 'https://en.wikipedia.org/wiki/Artificial_intelligence');
  assert.ok(doc, 'Expected extracted Wikipedia document');
  assert.equal(doc.title, 'Artificial intelligence');
  assert.equal(doc.sections.length, 3, 'Should keep Overview, History, Applications and drop References');
  assert.equal(doc.imageCount, 1);
  assert.ok(!JSON.stringify(doc).includes('[edit]'));
  assert.ok(!JSON.stringify(doc).includes('Ignore this citation'));
  assert.ok(!JSON.stringify(doc).includes('Ignore navbox'));
  assert.ok(doc.sections[0].images[0].url.startsWith('https://upload.wikimedia.org/'));

  const rawWithImgs = buildFullRawText(doc, [], '', true);
  assert.ok(rawWithImgs.includes('# Artificial intelligence'));
  assert.ok(rawWithImgs.includes('## History'));
  assert.ok(rawWithImgs.includes('[Image: Diagram showing major subfields'));

  const rawNoImgs = buildFullRawText(doc, [], '', false);
  assert.ok(!rawNoImgs.includes('[Image:'));

  const wikiHeadingWrappers = Array.from(
    { length: 8 },
    (_, i) =>
      `<div class="mw-heading mw-heading3"><h3>Topic ${i} with enough characters</h3><span class="mw-editsection">[edit]</span></div><p>Detailed paragraph explaining topic ${i} with plenty of prose content for testing.</p>`
  ).join('\n');
  const wikiFullWithHeadings = wikiHtml.replace('<h2>References</h2>', `${wikiHeadingWrappers}\n<h2>References</h2>`);
  assert.equal(
    inferHeuristicBlueprint(wikiFullWithHeadings),
    null,
    'Heuristic blueprint must never return 1-column mw-heading wrapper catalog'
  );

  const wikiScan = scanEntirePage(wikiFullWithHeadings, 'https://en.wikipedia.org/wiki/Artificial_intelligence');
  assert.ok(!wikiScan.sections.some((s) => s.id === 'catalog'), 'Should not produce bogus 1-col catalog');
  const contentSec = wikiScan.sections.find((s) => s.id === 'content');
  assert.ok(contentSec, 'Should produce content section');
  assert.deepEqual(
    Object.keys(contentSec.rows[0]),
    ['section_index', 'heading', 'question', 'content', 'word_count', 'image_caption', 'image_url']
  );
  const wikiCurated = heuristicCurateVariables(
    wikiScan.sections,
    'auto',
    wikiScan.isDetailPage,
    wikiScan.fullDocument
  );
  assert.equal(wikiCurated.activeSectionId, 'content');

  const qaDouble = buildQaPairsFromDocument(doc, {
    pairSeparator: ' : ',
    recordDelimiter: '\\n---\\n',
    quoteWrapper: 'double',
    questionPrefix: '',
    answerPrefix: '',
    includeImages: true,
    minAnswerWords: 4,
    maxChunkChars: 0,
    keywordFilter: '',
  });
  assert.equal(qaDouble.length, 3);
  const txtDouble = formatQaAsText(qaDouble, {
    pairSeparator: ' : ',
    recordDelimiter: '\\n---\\n',
    quoteWrapper: 'double',
    questionPrefix: '',
    answerPrefix: '',
    includeImages: true,
    minAnswerWords: 4,
    maxChunkChars: 0,
    keywordFilter: '',
  });
  assert.ok(txtDouble.includes('"What is Artificial intelligence?" : "'));
  assert.ok(txtDouble.includes('\n---\n'));

  const txtTriple = formatQaAsText(qaDouble, {
    pairSeparator: ' : ',
    recordDelimiter: '\\n"""\\n',
    quoteWrapper: 'triple',
    questionPrefix: '',
    answerPrefix: '',
    includeImages: false,
    minAnswerWords: 4,
    maxChunkChars: 0,
    keywordFilter: '',
  });
  assert.ok(txtTriple.includes('"""What is Artificial intelligence?""" : """'));
  assert.ok(txtTriple.includes('\n"""\n'));

  const qaFilteredChunked = buildQaPairsFromDocument(doc, {
    pairSeparator: '\\n',
    recordDelimiter: '\\n\\n',
    quoteWrapper: 'none',
    questionPrefix: 'Q: ',
    answerPrefix: 'A: ',
    includeImages: false,
    minAnswerWords: 5,
    maxChunkChars: 120,
    keywordFilter: 'Dartmouth',
  });
  assert.ok(qaFilteredChunked.length >= 2, 'Expected chunked History pairs for maxChunkChars=120');
  assert.ok(qaFilteredChunked.every((p) => p.section === 'History'));

  const batchDoc = {
    title: 'Batch extract (2 sites)',
    url: 'https://en.wikipedia.org/wiki/Artificial_intelligence',
    sectionCount: 2,
    wordCount: 20,
    imageCount: 0,
    sections: [
      {
        index: 0,
        heading: 'History',
        sourceTitle: 'Artificial intelligence',
        level: 2,
        paragraphs: ['The history of AI research started at Dartmouth in 1956 and evolved rapidly.'],
        text: 'The history of AI research started at Dartmouth in 1956 and evolved rapidly.',
        wordCount: 14,
        images: [],
      },
      {
        index: 1,
        heading: 'Overview',
        sourceTitle: 'DuckDB',
        level: 2,
        paragraphs: ['DuckDB is an in process SQL OLAP database management system built for analytics.'],
        text: 'DuckDB is an in process SQL OLAP database management system built for analytics.',
        wordCount: 13,
        images: [],
      },
    ],
  };
  const batchQa = buildQaPairsFromDocument(batchDoc, {
    pairSeparator: ' : ',
    recordDelimiter: '\\n---\\n',
    quoteWrapper: 'none',
    questionPrefix: '',
    answerPrefix: '',
    includeImages: false,
    minAnswerWords: 4,
    maxChunkChars: 0,
    keywordFilter: '',
  });
  assert.equal(batchQa[0].question, 'Explain History in Artificial intelligence.');
  assert.equal(batchQa[1].question, 'What is DuckDB?');

  console.log('10) Testing Advanced DOM Engine (single-pass) & RE2 Regex Toolkit...');
  const wikiWithLinks = wikiFullWithHeadings.replace(
    '<h2>Applications',
    '<p>Read more on <a href="https://example.org/ml">Machine learning</a> and <a href="https://example.org/dl">Deep learning</a> and <a href="https://example.org/cv">Computer vision</a>.</p>\n<h2>Applications'
  );
  const engWiki = runAdvancedDomEngine(
    wikiWithLinks,
    'https://en.wikipedia.org/wiki/Artificial_intelligence',
    { applyRegexClean: true }
  );
  assert.ok(engWiki.engineStats.parseMs < 500, `Expected fast single-pass parse, got ${engWiki.engineStats.parseMs}ms`);
  assert.ok(engWiki.sections.some((s) => s.id === 'content'));
  assert.ok(engWiki.sections.some((s) => s.id === 'links'), 'Expected links section');
  assert.ok(engWiki.sections.some((s) => s.id === 'images'), 'Expected images section');
  assert.ok(engWiki.fullDocument && engWiki.fullDocument.sections.length >= 3);

  const engAmz = runAdvancedDomEngine(amazonRichHtml, 'https://www.amazon.in/dp/B0HELIOS');
  assert.equal(engAmz.isDetailPage, true);
  assert.ok(engAmz.sections.some((s) => s.id === 'attributes' && s.rowCount >= 8));

  const cleanedText = applyRegexCleanToText(
    'Hello   world [1][edit] contact alice@secret.io from 10.0.0.5',
    ['strip_citations', 'normalize_whitespace', 'redact_pii']
  );
  assert.ok(!cleanedText.includes('[1]'));
  assert.ok(!cleanedText.includes('[edit]'));
  assert.ok(!cleanedText.includes('alice@secret.io'));
  assert.ok(!cleanedText.includes('10.0.0.5'));

  const specMatches = extractEntitiesFromText(
    'Cosmic Byte Helios 10,000 DPI sensor, 1000Hz polling, 65g weight, price ₹1,499',
    'extract_specs_units'
  );
  assert.ok(specMatches.some((m) => m.match.includes('10,000 DPI')), `Specs missing DPI: ${JSON.stringify(specMatches)}`);
  assert.ok(specMatches.some((m) => m.match.includes('1000Hz')), `Specs missing Hz: ${JSON.stringify(specMatches)}`);
  assert.ok(specMatches.some((m) => m.match.includes('65g')), `Specs missing 65g: ${JSON.stringify(specMatches)}`);

  const priceMatches = extractEntitiesFromText('Sale ₹1,499 (was ₹2,999)', 'extract_prices');
  assert.equal(priceMatches.length, 2);
  assert.equal(priceMatches[0].match, '₹1,499');

  const cleanSql = buildDuckDbRegexCleanSql(['heading', 'content'], 'content', 'strip_citations');
  assert.equal(validateReadOnlySQL(cleanSql.sql, 'query').valid, true, `Clean SQL blocked: ${cleanSql.sql}`);

  const piiSql = buildDuckDbRegexCleanSql(['heading', 'content'], 'content', 'redact_pii');
  assert.equal(validateReadOnlySQL(piiSql.sql, 'query').valid, true, `PII SQL blocked: ${piiSql.sql}`);

  const extractSql = buildDuckDbRegexExtractSql('content', '(\\b\\d+\\s?DPI\\b)', 'dpi_spec');
  assert.equal(validateReadOnlySQL(extractSql.sql, 'query').valid, true, `Extract SQL blocked: ${extractSql.sql}`);

  console.log('11) Testing 9-site benchmark regression fixes...');
  const sphinxHtml = `
    <html>
      <head><title>3. Intro to Python¶</title></head>
      <body>
        <main>
          <h1>3. Intro to Python¶</h1>
          <p>First line wrapped\nacross two lines cleanly.</p>
          <h2>3.1. Calculator¶</h2>
          <p>You can type an expression\nand Python prints the result.</p>
        </main>
      </body>
    </html>
  `;
  const engSphinx = runAdvancedDomEngine(sphinxHtml, 'https://docs.python.org/3/tutorial/introduction.html');
  assert.equal(engSphinx.fullDocument?.title, '3. Intro to Python');
  assert.ok(!engSphinx.fullDocument?.sections.some((s) => s.heading.includes('¶')), 'Pilcrow must be stripped');
  assert.ok(engSphinx.fullDocument?.sections[0].text.includes('wrapped across two lines'), 'Stray newline must collapse');

  const logoLeadHtml = `
    <html>
      <head><title>GitHub - duckdb/duckdb: Fast DB</title></head>
      <body>
        <article>
          <p><img src="https://example.org/hero-diagram.png" width="200" height="80" alt="DuckDB banner" /></p>
          <h2>DuckDB</h2>
          <p>DuckDB is an in-process analytical database designed for fast SQL analytics over files.</p>
          <h2>Reads and writes any data</h2>
          <p>DuckDB reads and writes CSV, Parquet, and JSON directly without external servers or ETL setup.</p>
        </article>
      </body>
    </html>
  `;
  const engLogo = runAdvancedDomEngine(logoLeadHtml, 'https://github.com/duckdb/duckdb');
  const contentLogo = engLogo.sections.find((s) => s.id === 'content');
  assert.ok(contentLogo && contentLogo.rows.every((r) => Number(r.word_count) > 0), 'No empty word_count=0 rows');
  assert.ok(contentLogo?.rows[0].image_url.includes('hero-diagram.png'), 'Leading image merged into first prose section');

  const nestedTableAndCardHtml = `
    <html>
      <body>
        <table class="shell"><tr><td><table><tr><td>1</td><td>2</td><td>3</td></tr><tr><td>a</td><td>b</td><td>c</td></tr><tr><td>x</td><td>y</td><td>z</td></tr></table></td></tr></table>
        <div class="thumbnail"><img src="/l1.jpg" /><h4 class="price">$299</h4><a class="title" href="/1">Laptop 1</a><p class="description">Fast 8GB laptop</p></div>
        <div class="thumbnail"><img src="/l2.jpg" /><h4 class="price">$399</h4><a class="title" href="/2">Laptop 2</a><p class="description">Fast 16GB laptop</p></div>
        <div class="thumbnail"><img src="/l3.jpg" /><h4 class="price">$499</h4><a class="title" href="/3">Laptop 3</a><p class="description">Fast 32GB laptop</p></div>
      </body>
    </html>
  `;
  const engNested = runAdvancedDomEngine(nestedTableAndCardHtml, 'https://example.org/laptops');
  assert.ok(!engNested.sections.some((s) => s.id === 'content' && s.rows.some((r) => r.heading === '$299')), 'Price h4 inside card must not become document section');

  const quotesHtml = `
    <html><body>
      <div class="quote"><span class="text">Quote 1</span><small class="author">Author A</small><div class="tags">Tags: <a class="tag" href="/t/life">life</a> <a class="tag" href="/t/wisdom">wisdom</a></div></div>
      <div class="quote"><span class="text">Quote 2</span><small class="author">Author B</small><div class="tags">Tags: <a class="tag" href="/t/ai">ai</a></div></div>
    </body></html>
  `;
  const engQuotes = runAdvancedDomEngine(quotesHtml, 'https://quotes.toscrape.com/');
  assert.equal(engQuotes.sections.find((s) => s.id === 'catalog')?.rows[0].tags, 'life, wisdom');

  const hnHtml = `
    <html><body>
      <table>
        <tr class="athing"><td class="title"><span class="rank">1.</span><span class="titleline"><a href="https://example.org/1">Story 1</a></span></td></tr>
        <tr class="athing"><td class="title"><span class="rank">2.</span><span class="titleline"><a href="https://example.org/2">Story 2</a></span></td></tr>
      </table>
    </body></html>
  `;
  const engHn = runAdvancedDomEngine(hnHtml, 'https://news.ycombinator.com/');
  assert.equal(engHn.sections.find((s) => s.id === 'catalog')?.rows[0].rank, '1');

  const bookDetailHtml = `
    <html><body>
      <div id="product_gallery"><div class="item active"><img src="../../media/cache/cover.jpg" alt="Cover" /></div></div>
      <div class="product_main"><h1>A Light in the Attic</h1><p class="price_color">£51.77</p><p class="star-rating Three"></p></div>
    </body></html>
  `;
  const engBook = runAdvancedDomEngine(bookDetailHtml, 'https://books.toscrape.com/catalogue/book/index.html');
  const bookAttr = engBook.sections.find((s) => s.id === 'attributes')!;
  assert.equal(bookAttr.rows.find((r) => r.variable === 'rating')?.value, '3 / 5');
  assert.ok(bookAttr.rows.find((r) => r.variable === 'main_image')?.value.includes('/media/cache/cover.jpg'));

  console.log('12) Testing SPA hydration extractor, JS shell detector, pagination & og:title polish...');
  const nextDataHtml = `
    <html>
      <head><title>Next Store</title></head>
      <body>
        <div id="__next"></div>
        <script id="__NEXT_DATA__" type="application/json">
          {"props":{"pageProps":{"products":[
            {"id":1,"title":"Mechanical Keyboard","price":"$129","url":"/p/1","image":"/i/1.jpg"},
            {"id":2,"title":"Ergonomic Mouse","price":"$79","url":"/p/2","image":"/i/2.jpg"},
            {"id":3,"title":"Ultrawide Monitor","price":"$599","url":"/p/3","image":"/i/3.jpg"}
          ]}}}
        </script>
      </body>
    </html>
  `;
  const hydratedRows = extractHydrationData(cheerio.load(nextDataHtml), 'https://nextstore.example/');
  assert.equal(hydratedRows.length, 3);
  assert.equal(hydratedRows[0].title, 'Mechanical Keyboard');
  assert.equal(hydratedRows[0].url, 'https://nextstore.example/p/1');

  const engHydrated = runAdvancedDomEngine(nextDataHtml, 'https://nextstore.example/');
  assert.equal(engHydrated.engineStats.hydrationExtracted, true);
  assert.equal(engHydrated.sections.find((s) => s.id === 'catalog')?.rowCount, 3);

  assert.equal(looksLikeEmptyJsShell('<html><body><div id="root"></div><script src="app.js"></script></body></html>', 0, 0), true);
  assert.equal(looksLikeEmptyJsShell('<html><body><script>var data = [];</script></body></html>', 0, 0), true);
  assert.equal(looksLikeEmptyJsShell('<html><body><p>Normal page content</p></body></html>', 200, 0), false);
  assert.equal(looksLikeEmptyJsShell('<html><body><div id="__next"></div></body></html>', 5, 10), false);

  assert.equal(
    detectNextPageUrl(cheerio.load('<ul class="pager"><li class="next"><a href="catalogue/page-2.html">next</a></li></ul>'), 'https://books.toscrape.com/'),
    'https://books.toscrape.com/catalogue/page-2.html'
  );
  assert.equal(
    detectNextPageUrl(cheerio.load('<a class="morelink" href="?p=2">More</a>'), 'https://news.ycombinator.com/'),
    'https://news.ycombinator.com/?p=2'
  );
  assert.equal(
    detectNextPageUrl(cheerio.load('<link rel="next" href="/page/2" />'), 'https://example.org/blog'),
    'https://example.org/page/2'
  );

  const wikiOgHtml = '<html><head><meta property="og:title" content="Artificial intelligence - Wikipedia" /></head><body><p>Artificial intelligence is intelligence demonstrated by machines and software systems across reasoning, learning, perception, and planning tasks worldwide.</p></body></html>';
  const engWikiOg = runAdvancedDomEngine(wikiOgHtml, 'https://en.wikipedia.org/wiki/Artificial_intelligence');
  assert.equal(engWikiOg.fullDocument?.title, 'Artificial intelligence');

  const ghOgHtml = '<html><head><meta property="og:title" content="GitHub - duckdb/duckdb" /></head><body><p>DuckDB is an in-process SQL OLAP database management system designed to execute fast analytical queries directly on local files.</p></body></html>';
  const engGhOg = runAdvancedDomEngine(ghOgHtml, 'https://github.com/duckdb/duckdb');
  assert.equal(engGhOg.fullDocument?.title, 'duckdb/duckdb');

  // Wikipedia-style wikitable whose tbody row 0 uses <th> headers + row-header <th> cells
  const wikiTableRows = Array.from(
    { length: 10 },
    (_, i) => `<tr><th>${i + 1}</th><td>Country ${i + 1}</td><td>${1000 - i * 50}</td></tr>`
  ).join('');
  const wikiTableHtml = `
    <html>
      <head>
        <title>GDP Table</title>
        <meta property="og:description" content="Sample economic table" />
      </head>
      <body>
        <table class="wikitable">
          <tbody>
            <tr><th>Rank</th><th>Country</th><th>GDP</th></tr>
            ${wikiTableRows}
          </tbody>
        </table>
      </body>
    </html>
  `;
  const engWikiTbl = runAdvancedDomEngine(wikiTableHtml, 'https://en.wikipedia.org/wiki/GDP');
  const wikiTblSec = engWikiTbl.sections.find((s) => s.id === 'tables');
  assert.ok(wikiTblSec && wikiTblSec.rowCount === 10, `Expected 10 wikitable rows, got ${wikiTblSec?.rowCount}`);
  assert.equal(wikiTblSec.rows[0].country, 'Country 1');
  assert.equal(wikiTblSec.rows[0].rank, '1');
  const wikiTblCur = heuristicCurateVariables(
    engWikiTbl.sections,
    'auto',
    engWikiTbl.isDetailPage,
    engWikiTbl.fullDocument
  );
  assert.equal(wikiTblCur.activeSectionId, 'tables');

  // 2-column exchange rate table should extract cleanly and win over 2-row meta attrs
  const fxRows = Array.from(
    { length: 10 },
    (_, i) => `<tr><td>CUR${i}</td><td>${(1.05 + i * 0.1).toFixed(2)}</td></tr>`
  ).join('');
  const fxHtml = `
    <html>
      <head>
        <title>Exchange Rates</title>
        <meta property="og:description" content="Daily reference rates" />
      </head>
      <body>
        <table>
          <thead><tr><th>Currency</th><th>Rate</th></tr></thead>
          <tbody>${fxRows}</tbody>
        </table>
      </body>
    </html>
  `;
  const engFx = runAdvancedDomEngine(fxHtml, 'https://www.ecb.europa.eu/rates');
  const fxSec = engFx.sections.find((s) => s.id === 'tables');
  assert.ok(fxSec && fxSec.rowCount === 10, `Expected 10 FX rows, got ${fxSec?.rowCount}`);
  assert.equal(fxSec.rows[0].currency, 'CUR0');
  const fxCur = heuristicCurateVariables(
    engFx.sections,
    'auto',
    engFx.isDetailPage,
    engFx.fullDocument
  );
  assert.equal(fxCur.activeSectionId, 'tables');

  // Single-section arXiv-style abstract with 100+ words should emit content and beat 2-row meta attrs
  const longAbstract =
    'Attention is all you need introduces the Transformer sequence transduction architecture relying entirely on self attention mechanisms without recurrence or convolution layers. Across multiple machine translation benchmarks the Transformer achieves strong translation quality while being significantly more parallelizable and requiring substantially less training time on modern hardware accelerators. Our experiments demonstrate consistent improvements on both large scale and smaller linguistic datasets, establishing a versatile foundation for natural language understanding, summarization, code generation, and multimodal modeling tasks across scientific research and engineering applications.';
  const arxivHtml = `
    <html>
      <head>
        <title>Attention Is All You Need</title>
        <meta property="og:description" content="Paper abstract" />
      </head>
      <body>
        <main><p>${longAbstract}</p></main>
      </body>
    </html>
  `;
  const engArxiv = runAdvancedDomEngine(arxivHtml, 'https://arxiv.org/abs/1706.03762');
  assert.ok(engArxiv.sections.some((s) => s.id === 'content'), 'Expected single-section content');
  const arxivCur = heuristicCurateVariables(
    engArxiv.sections,
    'auto',
    engArxiv.isDetailPage,
    engArxiv.fullDocument
  );
  assert.equal(arxivCur.activeSectionId, 'content');

  // Non-detail article with 8-row JSON-LD/meta attributes must still pick rich content over attributes
  const wikiMetaAttrHtml = `
    <html>
      <head>
        <title>Artificial intelligence - Wikipedia</title>
        <meta property="og:description" content="AI article" />
        <script type="application/ld+json">
          {"@type":"Article","name":"Artificial intelligence","headline":"Field of study","url":"https://en.wikipedia.org/wiki/AI","datePublished":"2001-10-08","dateModified":"2026-01-01","author":"Contributors","publisher":"Wikimedia"}
        </script>
      </head>
      <body>
        <article>
          <h2>Overview</h2>
          <p>${longAbstract}</p>
          <h2>History</h2>
          <p>${longAbstract}</p>
          <h2>Applications</h2>
          <p>${longAbstract}</p>
        </article>
      </body>
    </html>
  `;
  const engWikiMeta = runAdvancedDomEngine(wikiMetaAttrHtml, 'https://en.wikipedia.org/wiki/Artificial_intelligence');
  const wikiMetaCur = heuristicCurateVariables(
    engWikiMeta.sections,
    'auto',
    engWikiMeta.isDetailPage,
    engWikiMeta.fullDocument
  );
  assert.equal(wikiMetaCur.activeSectionId, 'content');

  console.log('13) Testing reproducible pipeline recipe export, safe import & Python script...');
  const recipeJson = buildPipelineRecipe({
    sourceType: 'file',
    sourceLabel: 'orders.csv',
    columns: [
      {
        id: 'c1',
        sourceName: 'price_usd',
        outputName: 'price_usd',
        duckdbType: 'DOUBLE',
        targetType: 'CURRENCY',
        included: true,
        role: 'default',
      },
    ],
    toggles: {
      keepImages: true,
      imageLabelMode: false,
      autoClean: true,
      nullHandling: 'keep',
      nullFillValue: 'N/A',
    },
    aiSteps: [
      {
        id: 's1',
        prompt: 'Keep price above 100',
        description: 'price_usd > 100',
        mode: 'filter',
        sql: 'price_usd > 100',
        enabled: true,
      },
    ],
    compiledSql: 'SELECT price_usd FROM raw_source WHERE price_usd > 100',
    selectorBlueprint: {
      rowSelector: '.card',
      source: 'heuristic',
      columns: [{ name: 'title', selector: 'h2', attr: 'text', type: 'TEXT' }],
    },
    regexBlueprint: {
      pattern: '^(\\d+)\\s+(.*)$',
      groupNames: ['id', 'label'],
      source: 'heuristic',
    },
  });
  const parsedGood = parsePipelineRecipe(recipeJson);
  assert.equal(parsedGood.ok, true);
  if (parsedGood.ok) {
    assert.equal(parsedGood.recipe.aiSteps.length, 1);
    assert.equal(parsedGood.recipe.columns[0].outputName, 'price_usd');
  }

  const badRecipeObj = JSON.parse(recipeJson);
  badRecipeObj.aiSteps[0].mode = 'query';
  badRecipeObj.aiSteps[0].sql = 'SELECT * FROM input_table; DROP TABLE raw_source';
  const parsedBad = parsePipelineRecipe(JSON.stringify(badRecipeObj));
  assert.equal(parsedBad.ok, false);

  const pyScript = buildPythonPipelineScript({
    sourceLabel: 'orders.csv',
    compiledSql: 'SELECT * FROM raw_source WHERE price_usd > 100',
    selectorBlueprint: {
      rowSelector: '.card',
      source: 'heuristic',
      columns: [{ name: 'title', selector: 'h2', attr: 'text', type: 'TEXT' }],
    },
    regexBlueprint: {
      pattern: '^(\\d+)\\s+(.*)$',
      groupNames: ['id', 'label'],
      source: 'heuristic',
    },
  });
  assert.equal(pyScript.includes('import duckdb'), true);
  assert.equal(pyScript.includes('PIPELINE_SQL'), true);
  assert.equal(pyScript.includes('scrape_with_blueprint'), true);
  assert.equal(pyScript.includes('REGEX_BLUEPRINT_JSON'), true);

  console.log('14) Testing per-IP rate limiter & concurrency semaphore...');
  resetRateLimits();
  const mkReq = (ip: string) =>
    new Request('http://localhost:3000/api/scrape', {
      headers: { 'x-forwarded-for': ip },
    });
  assert.equal(checkRateLimit(mkReq('203.0.113.1'), 'scrape', 2, 60_000).ok, true);
  assert.equal(checkRateLimit(mkReq('203.0.113.1'), 'scrape', 2, 60_000).ok, true);
  const blocked = checkRateLimit(mkReq('203.0.113.1'), 'scrape', 2, 60_000);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterSec >= 1, true);
  assert.equal(checkRateLimit(mkReq('203.0.113.2'), 'scrape', 2, 60_000).ok, true);
  resetRateLimits();

  const sem = createSemaphore(2);
  let peak = 0;
  let running = 0;
  await Promise.all(
    Array.from({ length: 5 }, () =>
      sem.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
      })
    )
  );
  assert.equal(peak, 2);
  assert.equal(sem.getActiveCount(), 0);

  console.log('ALL CORE CHECKS PASSED!');
}

runTests().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
