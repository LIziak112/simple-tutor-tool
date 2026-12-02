import { useEffect, useRef } from "react";
import { useLocation, useParams } from "react-router";
import { KernelTeacherAttemptDetailPage } from "@/kernel/KernelMigratedPages";

export default function TeacherGradingPage() {
  const { id } = useParams();
  const { hash, key } = useLocation();
  const paperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const paper = paperRef.current;
    if (!paper || !hash.startsWith("#grade-")) return;

    let anchor: string;
    try {
      anchor = decodeURIComponent(hash.slice(1));
    } catch {
      return;
    }

    function focusQuestion(scope: HTMLDivElement) {
      const directory = scope.querySelector('nav[aria-label="批改目录"]');
      if (!directory) return false;

      const linked = [...directory.querySelectorAll("a[href]")].some(
        (link) => link.getAttribute("href") === `#${anchor}`,
      );
      const matches = [...scope.querySelectorAll<HTMLElement>("section[id]")]
        .filter((section) => section.id === anchor);
      const [target] = matches;
      if (linked && matches.length === 1 && target) {
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start" });
      }
      return true;
    }

    if (focusQuestion(paper)) return;
    // The authorized grading directory and question sections arrive together after bootstrap.
    const observer = new MutationObserver(() => {
      if (focusQuestion(paper)) observer.disconnect();
    });
    observer.observe(paper, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [hash, id, key]);

  return (
    <div ref={paperRef} className="contents">
      <KernelTeacherAttemptDetailPage key={id} />
    </div>
  );
}
