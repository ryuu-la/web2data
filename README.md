# Raw2Dataset (`web2data`)

Turn websites, massive files, raw logs, and image folders into clean, ready-to-use datasets **without sending your bulk data to an LLM**.

**Try it live:** **[https://web2data.vercel.app](https://web2data.vercel.app)** *(runs in free No-AI / local DuckDB-WASM mode — zero signup required)*

[![Live Demo](https://img.shields.io/badge/Live_Demo-web2data.vercel.app-000000?style=flat-square&logo=vercel)](https://web2data.vercel.app)
![Next.js 15](https://img.shields.io/badge/Next.js-15-000000?style=flat-square&logo=next.js)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)
![DuckDB-WASM](https://img.shields.io/badge/DuckDB-WASM-FFF000?style=flat-square&logo=duckdb&logoColor=black)
![Playwright](https://img.shields.io/badge/Playwright-Core-2EAD33?style=flat-square&logo=playwright&logoColor=white)
![Privacy First](https://img.shields.io/badge/Privacy-Zero_Bulk_Exposure-3B82F6?style=flat-square)

---

## Live Demo

![Raw2Dataset live demo](docs/media/demo.gif)

**[Watch the 22s launch video with audio (`docs/media/demo.mp4`)](docs/media/demo.mp4)** — plain-English walkthrough showing 5 Wikipedia sites extracted with 0 AI calls, 1,000,000 rows profiled locally in 642 ms, the Privacy Shield, and one-click exports.

> **Try it live right now (no install needed):** **[https://web2data.vercel.app](https://web2data.vercel.app)**

---

## Why Raw2Dataset?

Most "AI scrapers" paste raw pages or CSV rows straight into an LLM. That breaks past a few hundred rows, leaks private data, hallucinates values, and burns API tokens.

Raw2Dataset splits the work into **Brain vs. Muscle**:

- **AI = The Brain (Rule Compiler):** Sees only **schema metadata (0 rows)**, a **PII-masked <=5-row sample**, or a **compact framing brief / HTML skeleton** to compile deterministic SQL CTEs, RE2 regexes, or CSS selectors.
- **Engine = The Muscle (100% Deterministic):** **DuckDB-WASM** and a **single-pass DOM / RE2 engine** execute those rules locally across 10 rows or 1,000,000+ rows with zero hallucinations.
- **No-AI Mode Built In:** Skip LLMs entirely whenever you want — the Advanced DOM Engine + 13 built-in RE2 Regex rules extract, clean, and format pages locally for 0 tokens.

---

## Screenshots

### 1. 1,000,000-Row Local Column Profiler (`DuckDB SUMMARIZE`)
Computes fill rates, distinct counts, min/max, mean, and median across all 1M rows in **642 ms** right inside browser memory (`0 data rows sent to AI`).

![1M row DuckDB SUMMARIZE profiler](docs/media/01-million-row-profiler.png)

### 2. Multi-URL Wikipedia Batch (No AI Mode)
Extracts 5 full Wikipedia articles (**234 sections, 41,990 words, 844 links, 51 images**) with a per-URL status report, cancel support, and **0 AI calls**.

![5-page Wikipedia batch in No AI mode](docs/media/02-wikipedia-batch-no-ai.png)

### 3. Raw Text & Deterministic Q&A Studio
Generates customizable `.txt` and Q&A pairs (`"`, `"""`, custom separators, chunking, keyword filters) 100% locally with per-article titles — ready to export or load straight into the table.

![Deterministic Q&A pairs studio](docs/media/03-raw-text-and-qa.png)

### 4. SQL & Privacy Proof Inspector
Every transformation compiles into readable DuckDB CTE SQL with tabs for the **Compiled SQL**, **Extractor blueprint**, and **Privacy proof** showing the exact outbound AI payload.

![Pipeline inspector drawer](docs/media/04-sql-privacy-inspector.png)

---

## How It Works

```mermaid
flowchart TD
    A["Input: Website / Batch | 1M-Row File / Text | Image Folder"] --> B["Sample Gatekeeper (0 rows / <=5 masked rows)"]
    A --> C["Full Local Data Stream"]
    B --> D["AI Brain (Gemini / Groq / No-AI Local)"]
    D --> E["Deterministic Blueprint (SQL CTEs / RE2 / CSS)"]
    C --> F["Local Muscle (DuckDB-WASM + Single-Pass DOM & RE2)"]
    E --> F
    F --> G["Virtual Grid + SUMMARIZE Profiler + Raw Text & Q&A"]
    G --> H["Exports: CSV | Parquet | JSON/JSONL | Excel | SQL | TXT/Q&A | ImageFolder ZIP | pipeline.py"]
```

---

## Verified Benchmarks

Measured locally on `http://localhost:3000`:

| Benchmark | Mode | Output | Speed | AI Calls |
| :--- | :--- | :--- | ---: | :--- |
| **1,000,000-row synthetic table** | DuckDB-WASM local | 1M generated, filtered (`price_usd > 500` -> `640,676`), and profiled | `983 ms` load / `568 ms` profile / `10 ms` filter | **0** |
| **50-site live benchmark** (9 categories: docs, news, wikis, tables, SaaS, AI labs, SPAs) | No-AI Engine | **45 / 50 OK** (2× HTTP 403 WAF, 1× Wiki 429 burst, 1× thin shell, 1× offline demo host) | **15.93 s** (`69.7 ms` avg parse) | **0** |
| **Table & reference highlights** (`Worldometers`, `Wiki GDP`, `ECB FX`, `GitHub Next.js`, `Gutenberg`) | No-AI Engine | `239r×11c`, `235r×5c`, `29r×5c`, `70r×5c`, `22r×3c` auto-selected | `<200 ms` parse/site | **0** |
| **5-page Wikipedia batch** (`AI`, `ML`, `Neural Network`, `LLM`, `DuckDB`) | No-AI Engine | **234 sections, 41,990 words**, 0 empty rows, 0 `[edit]` leaks | **~2.4 s** total (`1,222 ms` DOM parse) | **0** |
| **JS-rendered SPA** (`quotes.toscrape.com/js/`) | Auto JS + pagination | **20 quotes across 2 pages** (`renderedWithBrowser: true`) | `~3 s` | **0** |

---

## Key Features

- **1M+ Row Browser Engine (`@duckdb/duckdb-wasm`)**: Streams `.csv`, `.tsv`, `.json`, `.jsonl`, and `.parquet` directly from disk via `BROWSER_FILEREADER` with a 1-click **Load 1M row sample** demo.
- **Local Column Profiler (`DuckDB SUMMARIZE`)**: Fill-rate bars, distinct counts, min/max, mean, and median computed across all active rows locally. Automatically resets when switching datasets.
- **Single-Pass DOM Engine & No-AI Mode**: Extracts prose, catalogs, product specs, tables, links, and images in one `cheerio.load` pass with hydration decoding (`__NEXT_DATA__`, `__NUXT_DATA__`, Apollo/Redux states), pagination (`maxPages: 1..10`), and multi-URL batching (up to 15 URLs with cancel and summary strip).
- **13 Built-In RE2 Regex Rules**: Zero-AI cleaners and entity extractors (specs, prices, dates, emails, URLs, ratings, key-value lines) compiled into DuckDB SQL.
- **Raw Text & Deterministic Q&A Studio**: Clean `.txt` and Q&A pairs with double/triple quote wrappers, custom delimiters, chunk size, and keyword constraints — generated with zero AI tokens.
- **Reproducible Pipeline Compiler**: Export **`raw2dataset_pipeline.py`** (standalone Python + `duckdb` script, with optional BeautifulSoup helper) and **`raw2dataset_recipe.json`** (safely re-importable with Zod + read-only SQL checks).
- **ML Image Dataset Studio**: Folder drag-and-drop (`webkitdirectory`), filename-regex labeling, inline label edits synced back to DuckDB (`UPDATE raw_source`), optional Vision AI labeling (<=25 images), and streaming `STORE`-mode `.ZIP` exports (**ImageFolder** or **Metadata** layout).

---

## Privacy & Security

- **Hard Sample Gatekeeper:** Toggle between **Schema only (0 rows)** and **Masked sample (<=5 rows)** with automatic redaction of emails, phones, IDs, and IPs.
- **Read-Only SQL Guard:** Permits only `SELECT` / `WITH` pipelines; blocks `;`, DDL/DML (`DROP`, `DELETE`, `UPDATE`, `COPY`, `REPLACE`), and external file readers.
- **SSRF & Redirect Guard:** Validates resolved DNS/IPv4/IPv6 addresses on initial URLs, redirects (`<meta http-equiv="refresh">` included), pagination links, image proxies, and Playwright subresource routes.
- **API Hardening:** Per-IP sliding-window rate limits (`429` + `Retry-After`) on `/api/scrape`, `/api/compile-rules`, and `/api/label-images`, plus a concurrency semaphore (max 2 browser sessions).
- **No CAPTCHA Bypass:** Detects verification gates and stops cleanly instead of bypassing them.

---

## Quick Start

```bash
git clone https://github.com/ryuu-la/web2data.git
cd web2data
npm install
npm run dev
```

Open **[http://localhost:3000](http://localhost:3000)**.

### Optional Environment Variables (`.env.local`)

Everything works out of the box in **No-AI / Local Heuristic** mode. Copy `.env.example` to `.env.local` to enable LLM rule compilation or custom browser paths:

```env
GOOGLE_GENERATIVE_AI_API_KEY=...     # Default: Gemini 3.5 Flash Lite (+ Vision auto-label)
GEMINI_MODEL=gemini-3.5-flash-lite   # Optional model override
GROQ_API_KEY=...                     # Optional Groq Llama fallback
CHROME_EXECUTABLE_PATH=...           # Optional custom local Chromium path
BROWSER_WS_ENDPOINT=...              # Optional remote CDP WebSocket for cloud hosts
```

### Deployment Notes

- **Local / Docker (Render, Railway, Fly.io):** Full automatic Playwright JS rendering using local Chromium.
- **Vercel Serverless:** Runs DuckDB-WASM, static HTML, SSR hydration JSON, and all exports out of the box; set `BROWSER_WS_ENDPOINT` to attach a remote Chromium instance for SPA rendering.

---

## Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Start the local Next.js dev server |
| `npm run build` | Copy DuckDB-WASM assets to `public/duckdb/` and build production bundle |
| `npm run typecheck` | Run `tsc --noEmit` |
| `npm run test:unit` | Run the 14-group core verification suite (`scripts/verify-core.ts`) |
