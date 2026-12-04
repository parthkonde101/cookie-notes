'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Minus,
  Plus,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Alert } from '@/components/ui/feedback';
import { LoadingMessage } from '@/components/notes/loading-message';
import { MAX_PAGE_WIDTH, PdfPage } from '@/components/notes/pdf-page';
import type { WatermarkIdentity } from '@/components/notes/watermark';
import { cn } from '@/lib/utils';

interface ViewerProps {
  noteId: string;
  title: string;
  subtitle: string;
  backHref: string;
  /**
   * Which protected endpoint family to read through.
   *
   * Notes and previous-year papers are different models with different
   * authorisation rules, but the reader itself — token exchange, canvas
   * rasterisation, watermarking, telemetry — is identical, so the endpoint
   * prefix is the only thing that varies. Both families answer
   * POST <base>/<id>/view-token with a contentUrl to fetch. Per-reading
   * telemetry is note-only: papers return a null viewId and the reporter then
   * stays silent, so no events endpoint is called for them.
   */
  apiBase?: '/api/notes' | '/api/pyqs';
  /**
   * Hide the page and show the "Screenshots are Prohibited" panel when a
   * screenshot shortcut is used. On for notes; past papers turn it off.
   */
  screenshotShield?: boolean;
}

interface OpenResponse {
  /** Null for documents that are not tracked per reading (previous-year papers). */
  viewId: string | null;
  contentUrl: string;
  /**
   * The footer to draw on every page — the reader's opaque account reference — or
   * null when it is switched off (NOTE_WATERMARK_ENABLED=false). Null means nothing
   * is drawn and the page is painted exactly as the PDF has it.
   */
  watermark: { reference: string; issuedAt: string } | null;
}

type Status = 'loading' | 'ready' | 'error';

/**
 * The zoom stops, smallest to largest. 1 is "fit the available width", which is
 * what the reader has always done and stays the default.
 *
 * Fixed stops rather than a free multiplier: every step is a full re-rasterise
 * of every painted page, so a continuous control would queue a lot of work for
 * differences nobody can see. Quarter steps land on the round numbers people
 * expect — 50, 75, 100, 125, 150, 175, 200.
 */
const ZOOM_STOPS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const DEFAULT_ZOOM_INDEX = ZOOM_STOPS.indexOf(1);

/**
 * In-app PDF reader.
 *
 * Pages are rasterised to a canvas with pdf.js rather than handed to the
 * browser's built-in PDF plugin, which means there is no download button, no
 * print control and no selectable text layer to copy out — and it lets the
 * watermark be burned into the same pixels the reader sees.
 *
 * Pages always render to fit the available width; the browser's own zoom is
 * left to do the rest, so the toolbar carries page navigation only.
 *
 * Each page owns its canvas and its render lifecycle (see `PdfPage`). This
 * component is responsible for the three things that must be coordinated
 * across pages: which pages are near enough to the viewport to paint, how wide
 * they should paint, and — critically — not destroying the PDF document while
 * any page is still rendering into it.
 *
 * See the README for what this does and does not protect against.
 */
export function NoteViewer({
  noteId,
  title,
  subtitle,
  backHref,
  apiBase = '/api/notes',
  screenshotShield = true,
}: ViewerProps) {
  const [status, setStatus] = useState<Status>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [doc, setDoc] = useState<import('pdfjs-dist').PDFDocumentProxy | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(() => new Set([1]));
  const [pageWidth, setPageWidth] = useState(0);
  // Zoom is held once for the whole document, so every page rasterises at the
  // same scale and the reader never has pages of two different sizes.
  const [zoomIndex, setZoomIndex] = useState(DEFAULT_ZOOM_INDEX);
  const [obscured, setObscured] = useState(false);
  // Raised when a screenshot shortcut is starting; stays up until the reader
  // chooses to continue. See the content-protection effect below.
  const [shielded, setShielded] = useState(false);
  const shieldedRef = useRef(false);
  const [identity, setIdentity] = useState<WatermarkIdentity | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const viewIdRef = useRef<string | null>(null);
  const activeMsRef = useRef(0);
  const lastTickRef = useRef(Date.now());
  const maxPageRef = useRef(1);

  /**
   * Every render task currently painting a page of this document.
   *
   * pdf.js forbids tearing a document down while it is still rendering, and a
   * destroyed document makes in-flight renders fail in ways that leave a blank
   * canvas behind. Pages register here so teardown can cancel them and wait.
   */
  const tasksRef = useRef(new Set<import('pdfjs-dist').RenderTask>());

  // Stable for the life of the component, so it never re-triggers a page's
  // render effect.
  const registerTask = useCallback((task: import('pdfjs-dist').RenderTask) => {
    tasksRef.current.add(task);
    return () => {
      tasksRef.current.delete(task);
    };
  }, []);

  // --- telemetry -----------------------------------------------------------

  const report = useCallback(
    (body: Record<string, unknown>, beacon = false) => {
      if (!viewIdRef.current) return;
      const payload = JSON.stringify({ ...body, viewId: viewIdRef.current });
      const url = `${apiBase}/${noteId}/events`;

      if (beacon && typeof navigator !== 'undefined' && navigator.sendBeacon) {
        navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        return;
      }
      void fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: beacon,
      }).catch(() => undefined);
    },
    [noteId, apiBase],
  );

  const flagSuspicious = useCallback(
    (signal: string) => report({ type: 'suspicious', signal }),
    [report],
  );

  // --- load the document ---------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    let loaded: import('pdfjs-dist').PDFDocumentProxy | null = null;
    const tasks = tasksRef.current;

    async function load() {
      // Start pdf.js and its worker now, in parallel with authorising and downloading the
      // file below, rather than after it: the library and the worker script are a good part
      // of the wait on a slow connection, and they do not depend on the bytes.
      const engine = import('pdfjs-dist').then((pdfjs) => {
        pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
        return { pdfjs, worker: new pdfjs.PDFWorker() };
      });
      // A failure is reported where it is awaited below; this only stops it counting as unhandled.
      engine.catch(() => undefined);
      let engineUsed = false;

      try {
        // 1. Ask the server to authorise this reading session.
        const openResponse = await fetch(`${apiBase}/${noteId}/view-token`, {
          method: 'POST',
          cache: 'no-store',
        });

        if (!openResponse.ok) {
          const data = (await openResponse.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? 'This note is not available on your account.');
        }

        const open = (await openResponse.json()) as OpenResponse;
        if (cancelled) return;

        viewIdRef.current = open.viewId;
        setIdentity(open.watermark ? { reference: open.watermark.reference } : null);

        // 2. Fetch the bytes. They never touch a public URL and are not cached.
        const contentResponse = await fetch(open.contentUrl, { cache: 'no-store' });
        if (!contentResponse.ok) {
          throw new Error('We could not load this file. Please reopen the note.');
        }
        const buffer = await contentResponse.arrayBuffer();
        if (cancelled) return;

        // 3. Render with pdf.js (client-side only), on the worker already started. From here
        //    pdf.js owns the worker and destroys it with the document.
        const { pdfjs, worker } = await engine;
        engineUsed = true;

        const document_ = await pdfjs.getDocument({
          data: new Uint8Array(buffer),
          isEvalSupported: false,
          disableAutoFetch: true,
          worker,
        }).promise;

        if (cancelled) {
          void document_.destroy();
          return;
        }

        loaded = document_;
        setDoc(document_);
        setPageCount(document_.numPages);
        setStatus('ready');
        report({ type: 'heartbeat', pageCount: document_.numPages, page: 1 });
      } catch (error) {
        if (cancelled) return;
        setErrorMessage(error instanceof Error ? error.message : 'Something went wrong.');
        setStatus('error');
      } finally {
        // A worker that was started but never handed to a document (cancelled or failed early).
        if (!engineUsed) void engine.then(({ worker }) => worker.destroy(), () => undefined);
      }
    }

    void load();

    return () => {
      cancelled = true;

      // Tear the document down only once nothing is painting into it. Each page
      // also cancels its own task on unmount; this is the backstop that makes
      // the ordering explicit and waits for the cancellations to settle.
      const pending = [...tasks];
      tasks.clear();
      for (const task of pending) task.cancel();

      const settled = Promise.all(pending.map((task) => task.promise.catch(() => undefined)));
      void settled.then(() => loaded?.destroy());
    };
  }, [noteId, apiBase, report]);

  // --- how wide should a page paint ----------------------------------------

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Quantised so ordinary scroll-driven layout jitter never re-renders a
    // page, while a real resize or an orientation change does.
    const measure = () => {
      const available = container.clientWidth - 24;
      const quantised = Math.max(240, Math.round(available / 40) * 40);
      setPageWidth((current) => (current === quantised ? current : quantised));
    };

    measure();

    let frame = 0;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(frame);
      frame = window.setTimeout(measure, 250);
    });
    observer.observe(container);

    return () => {
      window.clearTimeout(frame);
      observer.disconnect();
    };
  }, [status]);

  // --- which pages are near enough to paint --------------------------------

  useEffect(() => {
    if (status !== 'ready' || pageCount === 0) return;
    const container = containerRef.current;
    if (!container) return;

    const observer = new IntersectionObserver(
      (entries) => {
        setVisiblePages((current) => {
          const next = new Set(current);
          let changed = false;

          for (const entry of entries) {
            const pageNumber = Number((entry.target as HTMLElement).dataset.pageWrapper);
            if (!pageNumber) continue;

            if (entry.isIntersecting) {
              if (!next.has(pageNumber)) {
                next.add(pageNumber);
                changed = true;
              }
              if (entry.intersectionRatio > 0.5) {
                setCurrentPage(pageNumber);
                if (pageNumber > maxPageRef.current) {
                  maxPageRef.current = pageNumber;
                  report({ type: 'page', page: pageNumber, pageCount });
                }
              }
            }
          }

          return changed ? next : current;
        });
      },
      { root: null, rootMargin: '600px 0px', threshold: [0, 0.5] },
    );

    const elements = container.querySelectorAll('[data-page-wrapper]');
    elements.forEach((element) => observer.observe(element));

    return () => observer.disconnect();
  }, [status, pageCount, report]);

  // --- hide pages far from the screen ---------------------------------------

  /**
   * Phones can screenshot the whole scrolling page at once: Safari's "Full
   * Page" screenshot saves it as a PDF, and Android's scrolling screenshot
   * stitches it into one image. Since painted pages stay painted, one scroll
   * through a note and one screenshot used to capture every page.
   *
   * Pages more than about a screen away from the visible area are now hidden,
   * so a whole-page capture only finds the few pages around the reader.
   *
   * Only visibility changes. The painted pixels stay in the canvas, so a page
   * coming back is shown on the next frame with nothing redrawn, and readers
   * never wait for it. The attribute is set straight on the DOM so scrolling
   * causes no React renders at all.
   */
  useEffect(() => {
    if (status !== 'ready' || pageCount === 0) return;
    const container = containerRef.current;
    if (!container) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          entry.target.toggleAttribute('data-offscreen', !entry.isIntersecting);
        }
      },
      // One full screen above and below what is visible.
      { root: null, rootMargin: '100% 0px', threshold: 0 },
    );

    const elements = container.querySelectorAll<HTMLElement>('[data-page-wrapper]');
    elements.forEach((element) => observer.observe(element));

    // The observer reports a frame late, which ordinary scrolling never
    // reveals because pages are shown a screen early. A jump of more than a
    // screen at once — tapping the iPhone status bar, a page button, a long
    // drag of the scrollbar — would land on hidden pages for that one frame.
    // Scroll events run before the frame is painted, so a jump settles the
    // pages right here instead.
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const jumped = Math.abs(y - lastY) > window.innerHeight;
      lastY = y;
      if (!jumped) return;
      const margin = window.innerHeight;
      elements.forEach((element) => {
        const rect = element.getBoundingClientRect();
        const near = rect.bottom > -margin && rect.top < window.innerHeight + margin;
        element.toggleAttribute('data-offscreen', !near);
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
      elements.forEach((element) => element.removeAttribute('data-offscreen'));
    };
  }, [status, pageCount]);

  // --- reading time --------------------------------------------------------

  useEffect(() => {
    if (status !== 'ready') return;
    lastTickRef.current = Date.now();

    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') {
        activeMsRef.current += Date.now() - lastTickRef.current;
      }
      lastTickRef.current = Date.now();
    }, 5_000);

    const beat = setInterval(() => {
      report({
        type: 'heartbeat',
        durationMs: activeMsRef.current,
        page: currentPage,
        pageCount,
      });
    }, 30_000);

    const finish = () => {
      report(
        { type: 'close', durationMs: activeMsRef.current, page: currentPage, pageCount },
        true,
      );
    };
    window.addEventListener('pagehide', finish);

    return () => {
      clearInterval(tick);
      clearInterval(beat);
      window.removeEventListener('pagehide', finish);
      finish();
    };
  }, [status, report, currentPage, pageCount]);

  // --- best-effort content protection -------------------------------------

  useEffect(() => {
    const stop = (event: Event) => event.preventDefault();

    /**
     * Hide the pages before a screenshot shortcut completes.
     *
     * The operating system takes Cmd+Shift+3/4/5 (macOS) and Win+Shift+S
     * (Windows) itself, so the final key often never reaches the page. But
     * every one of those shortcuts starts with two modifiers held together,
     * and the browser does see those. Hiding the pages at that moment means
     * the capture finds a blank reader.
     *
     * The attribute is set directly on the DOM rather than through state so
     * the pages disappear on the next paint, without waiting for a render.
     * It stays up until the reader clicks Continue: Cmd+Shift+4 releases the
     * keys before the area is dragged out, and that drag goes to the
     * operating system, not to this page.
     */
    const isWindows = /Windows/i.test(navigator.userAgent);

    const raiseShield = (signal: string) => {
      if (!screenshotShield) return;
      containerRef.current?.setAttribute('data-shield', 'on');
      if (shieldedRef.current) return;
      shieldedRef.current = true;
      setShielded(true);
      flagSuspicious(signal);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const meta = event.ctrlKey || event.metaKey;

      if (meta && ['p', 's'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        flagSuspicious(event.key.toLowerCase() === 'p' ? 'print_shortcut' : 'save_shortcut');
      }

      // Cmd (macOS) or the Windows key, together with Shift, in either order.
      // Older Firefox on Windows names the Windows key 'OS'.
      const commandHeld = event.metaKey || event.key === 'Meta' || event.key === 'OS';
      const shiftHeld = event.shiftKey || event.key === 'Shift';
      if (commandHeld && shiftHeld) raiseShield('screenshot_keys');

      checkGameBar(event);

      // When the final key does arrive, `event.key` is the shifted symbol
      // ('#', '$', '%' on a US Mac keyboard), so match the physical key.
      if (commandHeld && shiftHeld && /^Digit[3-6]$|^KeyS$/.test(event.code)) {
        flagSuspicious('screenshot_shortcut');
      }
    };

    // Windows captures PrintScreen before the page hears it, and some browsers
    // only report it on release. Too late for this capture, but it hides the
    // page from the next one.
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'PrintScreen') raiseShield('print_screen');
      checkGameBar(event);
    };

    /**
     * Xbox Game Bar, on Windows only: Win+G opens it, Win+Alt+R records and
     * Win+Alt+G saves the last 30 seconds. (Win+Alt+PrtScn is caught as
     * PrintScreen above.) Windows usually acts on these before the page hears
     * the final key, so the capture may already be taken — the panel then
     * works as a warning, and the attempt is still recorded. Checked on key
     * down and key up, because Windows may swallow one of the two.
     */
    function checkGameBar(event: KeyboardEvent) {
      if (!isWindows || !event.metaKey) return;
      const gameBar =
        event.code === 'KeyG' || (event.altKey && event.code === 'KeyR');
      if (gameBar) raiseShield('game_bar');
    }

    const onBeforePrint = () => flagSuspicious('print_dialog');

    const onVisibility = () => {
      const hidden = document.visibilityState !== 'visible';
      setObscured(hidden);
      if (hidden) flagSuspicious('window_hidden');
    };

    document.addEventListener('contextmenu', stop);
    document.addEventListener('selectstart', stop);
    document.addEventListener('dragstart', stop);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('beforeprint', onBeforePrint);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      document.removeEventListener('contextmenu', stop);
      document.removeEventListener('selectstart', stop);
      document.removeEventListener('dragstart', stop);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('beforeprint', onBeforePrint);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [flagSuspicious, screenshotShield]);

  const lowerShield = useCallback(() => {
    containerRef.current?.removeAttribute('data-shield');
    shieldedRef.current = false;
    setShielded(false);
  }, []);

  // --- navigation ----------------------------------------------------------

  const goToPage = useCallback((pageNumber: number) => {
    const target = containerRef.current?.querySelector<HTMLElement>(
      `[data-page-wrapper="${pageNumber}"]`,
    );
    target?.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'start',
    });
  }, []);

  const pages = useMemo(
    () => Array.from({ length: pageCount }, (_, index) => index + 1),
    [pageCount],
  );

  const zoom = ZOOM_STOPS[zoomIndex];

  /**
   * The width of the page column.
   *
   * The same expression `PdfPage` rasterises to, so the box a page sits in and
   * the canvas inside it always agree. Below 100% the column narrows and stays
   * centred; above it the column outgrows the reader and the scroller takes
   * over horizontally.
   */
  const contentWidth = pageWidth > 0 ? Math.min(pageWidth, MAX_PAGE_WIDTH) * zoom : undefined;

  if (status === 'error') {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <Alert variant="error" title="This note could not be opened">
          {errorMessage}
        </Alert>
        <Button asChild variant="outline" className="mt-4">
          <Link href={backHref}>
            <ArrowLeft className="size-4" /> Go back
          </Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col bg-background">
      {/* Toolbar */}
      <header className="sticky top-0 z-30 border-b border-border bg-background/95 backdrop-blur print-hidden">
        <div className="flex h-14 items-center gap-3 px-3 sm:px-4">
          <Button asChild variant="ghost" size="icon-sm" aria-label="Back">
            <Link href={backHref}>
              <ArrowLeft className="size-4" />
            </Link>
          </Button>

          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium leading-tight">{title}</p>
            <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
          </div>

          {/* Zoom. Same shape as the page control beside it so the toolbar
              reads as one row of controls rather than two competing widgets. */}
          <div className="flex shrink-0 items-center gap-1 rounded-md border border-border px-1">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Zoom out"
              disabled={status !== 'ready' || zoomIndex <= 0}
              onClick={() => setZoomIndex((index) => Math.max(0, index - 1))}
            >
              <Minus className="size-4" />
            </Button>
            <span
              className="min-w-[3rem] text-center text-xs tabular-nums"
              aria-live="polite"
              aria-label={`Zoom ${Math.round(zoom * 100)} percent`}
            >
              {Math.round(zoom * 100)}%
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Zoom in"
              disabled={status !== 'ready' || zoomIndex >= ZOOM_STOPS.length - 1}
              onClick={() => setZoomIndex((index) => Math.min(ZOOM_STOPS.length - 1, index + 1))}
            >
              <Plus className="size-4" />
            </Button>
          </div>

          <div className="flex shrink-0 items-center gap-1 rounded-md border border-border px-1">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Previous page"
              disabled={currentPage <= 1}
              onClick={() => goToPage(currentPage - 1)}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <span className="min-w-[4.5rem] text-center text-xs tabular-nums">
              {currentPage} / {pageCount || '–'}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Next page"
              disabled={currentPage >= pageCount}
              onClick={() => goToPage(currentPage + 1)}
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      </header>

      {/* Pages */}
      <div
        ref={containerRef}
        className={cn(
          // overflow-x so a zoomed page can be scrolled to rather than clipped.
          'protected-content no-select relative flex-1 overflow-auto bg-muted/30 px-3 py-6 sm:px-6',
          obscured && 'select-none',
        )}
      >
        {status === 'loading' && (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-muted-foreground">
            <Loader2 className="size-6 animate-spin" />
            <LoadingMessage />
          </div>
        )}

        <div
          className="mx-auto flex flex-col items-center gap-6"
          style={contentWidth ? { width: contentWidth } : undefined}
        >
          {doc &&
            pages.map((pageNumber) => (
              <PdfPage
                key={pageNumber}
                doc={doc}
                pageNumber={pageNumber}
                width={pageWidth}
                zoom={zoom}
                identity={identity}
                shouldRender={visiblePages.has(pageNumber)}
                registerTask={registerTask}
              />
            ))}
        </div>

        {/* Blur the content when the window loses focus. */}
        {obscured && (
          <div className="pointer-events-none fixed inset-0 z-20 flex items-center justify-center bg-background/80 backdrop-blur-md">
            <div className="flex items-center gap-2 rounded-md border border-border bg-card px-4 py-3 text-sm">
              <ShieldCheck className="size-4 text-primary" />
              Content hidden while this window is not in focus
            </div>
          </div>
        )}

        {/* Screenshot shield: fully opaque, so a capture shows nothing. */}
        {shielded && (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="screenshot-shield-title"
            className="fixed inset-0 z-40 flex items-center justify-center bg-background px-4"
          >
            <div className="flex max-w-sm flex-col items-center gap-3 rounded-lg border border-border bg-card px-6 py-5 text-center">
              <ShieldCheck className="size-5 text-primary" />
              <p id="screenshot-shield-title" className="text-sm font-medium">
                Screenshots are Prohibited
              </p>
              <p className="text-xs text-muted-foreground">
                This content is copyrighted by Cookie Notes.
              </p>
              <Button size="sm" onClick={lowerShield} autoFocus>
                Continue reading
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* The notice describes the watermark, so it goes when the watermark does. */}
      {identity && (
        <footer className="border-t border-border px-4 py-2.5 print-hidden">
          <p className="flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
            <AlertTriangle className="size-3" />
            Personalised copy — sharing or redistributing it is traceable to your account.
          </p>
        </footer>
      )}
    </div>
  );
}
