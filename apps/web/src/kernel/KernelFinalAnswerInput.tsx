import 'mathlive/fonts.css';
import 'mathlive/static.css';

import { Calculator, Keyboard } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { MathfieldElement as MathfieldElementType } from 'mathlive';

export interface MathfieldConstructorLike {
  fontsDirectory: string | null;
  soundsDirectory: string | null;
  new (): HTMLElement & {
    value: string;
    readOnly: boolean;
  };
}

/**
 * 在实例化 `<math-field>` 前显式锁定本地字体与零音效目录，
 * 配合本地打包的 `mathlive/fonts.css`，确保 100% 零外部 CDN 请求。
 */
export function configureLocalMathfield(ctor: {
  fontsDirectory: string | null;
  soundsDirectory: string | null;
}): void {
  ctor.fontsDirectory = null;
  ctor.soundsDirectory = null;
}

function isMathfieldConstructor(val: unknown): val is typeof MathfieldElementType {
  return typeof val === 'function' && 'prototype' in val;
}

export interface KernelFinalAnswerInputProps {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (nextValue: string) => void;
  readonly placeholder?: string | undefined;
  readonly hintText?: string | undefined;
  readonly hintId?: string | undefined;
  readonly multiline?: boolean | undefined;
  readonly rows?: number | undefined;
  readonly inkAnchor?: string | undefined;
}

/**
 * 恢复 V2 FinalAnswerInput：
 * - 默认渲染普通文本输入框（兼容 iPad Apple Pencil 随手写 Scribble）；
 * - 点击「公式键盘」动态按需 `import("mathlive")`，在创建 `<math-field>` 前锁死
 *   `MathfieldElement.fontsDirectory = null` 与 `soundsDirectory = null`，双向同步 LaTeX 字符串。
 */
export function KernelFinalAnswerInput({
  id,
  label,
  value,
  disabled,
  onChange,
  placeholder = '输入数值、表达式或简短答案（如 0.5、1/2）',
  hintText,
  hintId,
  multiline = false,
  rows = 3,
  inkAnchor,
}: KernelFinalAnswerInputProps) {
  const [mode, setMode] = useState<'text' | 'math'>('text');
  const [mathReady, setMathReady] = useState(false);
  const [useFallbackMathDom, setUseFallbackMathDom] = useState(false);

  const mathHostRef = useRef<HTMLDivElement>(null);
  const mathElementRef = useRef<(HTMLElement & { value?: string; readOnly?: boolean }) | null>(null);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const latestDisabledRef = useRef(disabled);
  latestDisabledRef.current = disabled;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (mode !== 'math') {
      mathElementRef.current = null;
      setMathReady(false);
      setUseFallbackMathDom(false);
      return;
    }

    let cancelled = false;
    const host = mathHostRef.current;
    if (!host) return;

    void import('mathlive')
      .then((mod: unknown) => {
        if (cancelled || !mathHostRef.current) return;
        const maybeCtor =
          typeof mod === 'object' && mod !== null ? Reflect.get(mod, 'MathfieldElement') : undefined;

        if (isMathfieldConstructor(maybeCtor)) {
          configureLocalMathfield(maybeCtor);
          try {
            if (typeof customElements !== 'undefined' && !customElements.get('math-field')) {
              customElements.define('math-field', maybeCtor);
            }
            const field = new maybeCtor();
            field.value = latestValueRef.current;
            field.readOnly = latestDisabledRef.current;
            field.setAttribute('aria-label', `${label}（数学公式输入）`);
            field.setAttribute('data-fonts-directory', String(maybeCtor.fontsDirectory));
            field.setAttribute('data-sounds-directory', String(maybeCtor.soundsDirectory));
            field.className =
              'block min-h-11 w-full rounded-xl border border-[var(--border-control)] bg-card px-3.5 py-2 text-base text-foreground shadow-2xs focus-within:border-primary focus-within:outline-none focus-within:ring-2 focus-within:ring-ring/25';
            const onInput = () => {
              onChangeRef.current(field.value);
            };
            field.addEventListener('input', onInput);
            mathHostRef.current.replaceChildren(field);
            mathElementRef.current = field;
            setUseFallbackMathDom(false);
            setMathReady(true);
            return;
          } catch {
            // 无完整 Web Component ShadowDOM 的测试环境自动退回本地零 CDN `<math-field>` 节点
          }
        }
        setUseFallbackMathDom(true);
        setMathReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setUseFallbackMathDom(true);
          setMathReady(true);
        }
      });

    return () => {
      cancelled = true;
      if (host) host.replaceChildren();
      mathElementRef.current = null;
    };
  }, [label, mode]);

  useEffect(() => {
    const el = mathElementRef.current;
    if (!el) return;
    if (el.value !== value) {
      el.value = value;
    }
    el.readOnly = disabled;
  }, [disabled, value]);

  return (
    <div className="space-y-1.5" data-question-ink-anchor={inkAnchor}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <label htmlFor={id} className="min-w-0 font-medium text-foreground">
          {label}
        </label>
        <div className="flex items-center gap-2">
          {hintText ? (
            <span id={hintId} className="shrink-0 whitespace-nowrap tabular-nums">
              {hintText}
            </span>
          ) : null}
          <button
            type="button"
            aria-pressed={mode === 'math'}
            onClick={() => setMode((cur) => (cur === 'text' ? 'math' : 'text'))}
            className={`inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
              mode === 'math'
                ? 'border-primary bg-[var(--surface-selected)] text-primary shadow-2xs'
                : 'border-[var(--border-control)] bg-card text-foreground hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            {mode === 'math' ? (
              <>
                <Keyboard aria-hidden className="size-3.5 shrink-0" />
                <span>关闭公式键盘</span>
              </>
            ) : (
              <>
                <Calculator aria-hidden className="size-3.5 shrink-0" />
                <span>公式键盘</span>
              </>
            )}
          </button>
        </div>
      </div>

      {mode === 'text' ? (
        multiline ? (
          <textarea
            id={id}
            aria-describedby={hintId}
            rows={rows}
            disabled={disabled}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="w-full resize-y rounded-xl border border-[var(--border-control)] bg-card px-3.5 py-2.5 text-sm leading-relaxed text-foreground shadow-2xs transition-colors placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/25 disabled:opacity-60"
          />
        ) : (
          <input
            id={id}
            type="text"
            aria-describedby={hintId}
            disabled={disabled}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="min-h-11 w-full rounded-xl border border-[var(--border-control)] bg-card px-3.5 py-2 text-sm text-foreground shadow-2xs transition-colors placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/25 disabled:opacity-60"
          />
        )
      ) : (
        <div className="space-y-1.5" data-slot="mathlive-field-container">
          <div ref={mathHostRef} />
          {!mathReady ? (
            <p role="status" className="text-xs text-muted-foreground">
              正在加载本地公式键盘…
            </p>
          ) : null}
          {useFallbackMathDom ? (
            <div
              data-math-field-fallback="local"
              data-fonts-directory="null"
              data-sounds-directory="null"
              className="rounded-xl border border-[var(--border-control)] bg-card px-3.5 py-2"
            >
              <input
                id={id}
                type="text"
                aria-label={`${label}（LaTeX 公式模式）`}
                disabled={disabled}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                placeholder="输入 LaTeX 数学公式（如 \frac{3}{2} 或 \sqrt{2}）"
                className="min-h-11 w-full bg-transparent font-mono text-sm text-foreground outline-none disabled:opacity-60"
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
