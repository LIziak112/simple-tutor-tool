import { Keyboard, Sigma } from 'lucide-react';
import type { MathfieldElement as MathfieldElementType } from 'mathlive';
import { useEffect, useRef, useState } from 'react';

export interface MathfieldConstructorLike {
  fontsDirectory: string | null;
  soundsDirectory: string | null;
  new (): HTMLElement & {
    value: string;
    readOnly: boolean;
  };
}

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
  readonly allowMathKeyboard?: boolean | undefined;
  readonly inkAnchor?: string | undefined;
}

export function KernelFinalAnswerInput({
  id,
  label,
  value,
  disabled,
  onChange,
  placeholder = '填写最终答案（如计算结果）',
  hintText,
  hintId,
  multiline = false,
  rows = 3,
  allowMathKeyboard = true,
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
    if (!allowMathKeyboard && mode !== 'text') {
      setMode('text');
    }
  }, [allowMathKeyboard, mode]);

  useEffect(() => {
    if (mode !== 'math' || !allowMathKeyboard) {
      mathElementRef.current = null;
      setMathReady(false);
      setUseFallbackMathDom(false);
      return;
    }

    let cancelled = false;
    const host = mathHostRef.current;
    if (!host) return;

    void Promise.all([
      import('mathlive'),
      import('mathlive/fonts.css'),
      import('mathlive/static.css'),
    ])
      .then(([mod]: [unknown, unknown, unknown]) => {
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
            field.setAttribute('aria-label', label);
            field.setAttribute('data-fonts-directory', String(maybeCtor.fontsDirectory));
            field.setAttribute('data-sounds-directory', String(maybeCtor.soundsDirectory));
            field.className =
              'math-field-final-answer block h-11 w-full rounded-md border border-border bg-background px-3 text-base text-foreground outline-none focus-within:border-primary focus-within:ring-2 focus-within:ring-ring/30';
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
            // Fallback DOM for jsdom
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
  }, [allowMathKeyboard, label, mode]);

  useEffect(() => {
    const el = mathElementRef.current;
    if (!el) return;
    if (el.value !== value) {
      el.value = value;
    }
    el.readOnly = disabled;
  }, [disabled, value]);

  const effectiveMode = allowMathKeyboard ? mode : 'text';

  return (
    <div className="flex flex-col gap-1.5" data-question-ink-anchor={inkAnchor}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="min-w-0 text-sm font-medium text-foreground">
          {label}
        </label>
        <div className="flex items-center gap-2">
          {hintText ? (
            <span id={hintId} className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
              {hintText}
            </span>
          ) : null}
          {allowMathKeyboard && !disabled ? (
            <fieldset
              aria-label="输入方式"
              className="m-0 flex overflow-hidden rounded-lg border border-border p-0"
            >
              <button
                type="button"
                aria-pressed={effectiveMode === 'text'}
                onClick={() => setMode('text')}
                className={`flex h-11 pointer-coarse:min-h-11 items-center gap-1.5 px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  effectiveMode === 'text'
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-background text-foreground hover:bg-muted'
                }`}
              >
                <Keyboard aria-hidden className="size-4" />
                <span>普通输入</span>
              </button>
              <button
                type="button"
                aria-pressed={effectiveMode === 'math'}
                onClick={() => setMode('math')}
                className={`flex h-11 pointer-coarse:min-h-11 items-center gap-1.5 px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                  effectiveMode === 'math'
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-background text-foreground hover:bg-muted'
                }`}
              >
                <Sigma aria-hidden className="size-4" />
                <span>数学键盘</span>
              </button>
            </fieldset>
          ) : null}
        </div>
      </div>

      {effectiveMode === 'text' ? (
        multiline ? (
          <textarea
            id={id}
            aria-describedby={hintId}
            rows={rows}
            disabled={disabled}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="w-full resize-y rounded-md border border-border bg-muted/35 px-3 py-2.5 text-base leading-relaxed text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary focus:bg-background focus:ring-2 focus:ring-ring/30 disabled:opacity-60"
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
            className="h-11 min-w-0 w-full rounded-md border border-border bg-muted/35 px-3 text-base text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary focus:bg-background focus:ring-2 focus:ring-ring/30 disabled:opacity-60"
          />
        )
      ) : (
        <div className="space-y-1.5" data-slot="mathlive-field-container">
          <div ref={mathHostRef} />
          {!mathReady ? (
            <p
              role="status"
              aria-live="polite"
              className="flex h-11 items-center rounded-md border border-border bg-muted/40 px-3 text-sm text-muted-foreground"
            >
              数学键盘加载中…
            </p>
          ) : null}
          {useFallbackMathDom ? (
            <div
              data-math-field-fallback="local"
              data-fonts-directory="null"
              data-sounds-directory="null"
              className="rounded-md border border-border bg-muted/35 px-3"
            >
              <input
                id={id}
                type="text"
                aria-label={`${label}（LaTeX 公式模式）`}
                disabled={disabled}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                placeholder="输入 LaTeX 数学公式（如 \frac{3}{2} 或 \sqrt{2}）"
                className="h-11 w-full bg-transparent font-mono text-sm text-foreground outline-none disabled:opacity-60"
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
