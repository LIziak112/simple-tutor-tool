import { useEffect, useMemo, useRef } from 'react';
import { HtmlSandboxController, SANDBOX_STRICT_CSP } from '@ownclass/workspace-shell';

export interface HtmlSandboxFrameProps {
  readonly title: string;
  readonly bodyHtml: string;
  readonly width: number;
  readonly height: number;
  readonly annotationOverlayActive: boolean;
  readonly onSandboxEvent?: (event: {
    readonly kind: string;
    readonly clampedPoint?: { readonly x: number; readonly y: number };
  }) => void;
}

/** Strips dangerous breakout / meta-refresh patterns from bodyHtml before srcDoc assembly (P1-7). */
function sanitizeSandboxBodyHtml(raw: string): string {
  return raw
    .replace(/<\/body>/gi, '')
    .replace(/<\/html>/gi, '')
    .replace(/<meta[^>]+http-equiv\s*=\s*['"]?refresh['"]?[^>]*>/gi, '');
}

/**
 * Plane 3 Layer 1 Four-Dimensional HTML Sandbox Frame (W-A7 / W-13 / V-18, P1-7 hardened):
 * 1. `sandbox="allow-scripts"` (NEVER `allow-same-origin`) + strict CSP + `referrerPolicy="no-referrer"`
 * 2. Pointer routing (`pointer-events: none` during annotation overlay)
 * 3. Keyboard focus isolation (`inert` attribute during annotation overlay blocks Tab trap)
 * 4. Reuses single HtmlSandboxController instance & stable callback ref (zero per-message re-instantiation)
 */
export function HtmlSandboxFrame({
  title,
  bodyHtml,
  width,
  height,
  annotationOverlayActive,
  onSandboxEvent,
}: HtmlSandboxFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const controllerRef = useRef<{ source: unknown; ctrl: HtmlSandboxController } | null>(null);
  const onEventRef = useRef(onSandboxEvent);
  onEventRef.current = onSandboxEvent;

  const srcDoc = useMemo(() => {
    const safeBody = sanitizeSandboxBodyHtml(bodyHtml);
    return `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta http-equiv="Content-Security-Policy" content="${SANDBOX_STRICT_CSP}" /></head><body>${safeBody}</body></html>`;
  }, [bodyHtml]);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    const getOrUpdateController = () => {
      const win = iframe.contentWindow;
      if (!controllerRef.current || controllerRef.current.source !== win) {
        controllerRef.current = {
          source: win,
          ctrl: new HtmlSandboxController({ expectedSource: win, bounds: { width, height } }),
        };
      }
      return controllerRef.current.ctrl;
    };

    const onMessage = (ev: MessageEvent) => {
      const ctrl = getOrUpdateController();
      const result = ctrl.handlePostMessage({ source: ev.source, data: ev.data });
      if (result.accepted) {
        onEventRef.current?.({
          kind: result.kind,
          ...(result.clampedPoint ? { clampedPoint: result.clampedPoint } : {}),
        });
      }
    };

    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      controllerRef.current = null;
    };
  }, [height, width]);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    if (annotationOverlayActive) {
      iframe.setAttribute('inert', '');
    } else {
      iframe.removeAttribute('inert');
    }
  }, [annotationOverlayActive]);

  return (
    <iframe
      ref={iframeRef}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      style={{
        width: `${width}px`,
        height: `${height}px`,
        border: 0,
        pointerEvents: annotationOverlayActive ? 'none' : 'auto',
      }}
    />
  );
}
