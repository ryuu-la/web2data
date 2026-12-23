import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#000000] px-6 text-center">
      <div className="max-w-md rounded-2xl border border-[#272727] bg-[#181818] p-8">
        <p className="caption-3 font-mono text-[#A1A1AA]">404</p>
        <h1 className="heading-5 mt-2 text-white">Page not found</h1>
        <p className="body-6 mt-3 text-[#A1A1AA]">
          That route does not exist in Raw2Dataset. Return to the workspace to load files, extract pages, or prepare images.
        </p>
        <Link
          href="/"
          className="button-sm mt-6 inline-flex items-center justify-center rounded-lg bg-white px-4 py-2 text-[#181818] transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[#E5E5E5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3B82F6] active:scale-[0.98]"
        >
          Back to workspace
        </Link>
      </div>
    </main>
  );
}
