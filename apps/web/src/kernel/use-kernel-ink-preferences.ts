import type { InkProfileConfig } from '@tutor/contract';
import { useMemo, useSyncExternalStore } from 'react';
import {
  getInkProfileSelection,
  subscribeInkProfileSelection,
} from '@/features/ink/ink-profile-store';
import {
  getSessionInputPreference,
  type InkSessionInputPreference,
  onSessionInputPreferenceChange,
} from '@/features/ink/input-preference';

export interface KernelInkPreferences {
  readonly hasCustomProfile: boolean;
  readonly profileKey: string;
  readonly allowTouchDraw: boolean;
  readonly inkPad: { readonly color: string; readonly width: number };
  readonly materialInk: { readonly color: string; readonly width: number };
  readonly evidenceCanvas: { readonly color: string; readonly weight: number };
}

const INK_PAD_COLORS: Readonly<Record<InkProfileConfig['color'], string>> = {
  black: '#1C1B1A',
  blue: '#1D4ED8',
  red: '#B91C1C',
};

const INK_PAD_WIDTHS: Readonly<Record<InkProfileConfig['size'], number>> = {
  thin: 2.0,
  medium: 2.75,
  thick: 4.5,
};

const MATERIAL_INK_COLORS: Readonly<Record<InkProfileConfig['color'], string>> = {
  black: '#1C1B1A',
  blue: '#2563EB',
  red: '#C83E37',
};

const MATERIAL_INK_WIDTHS: Readonly<Record<InkProfileConfig['size'], number>> = {
  thin: 2.0,
  medium: 2.5,
  thick: 4.0,
};

const EVIDENCE_CANVAS_COLORS: Readonly<Record<InkProfileConfig['color'], string>> = {
  black: '#1f2328',
  blue: '#1d4ed8',
  red: '#dc2626',
};

const EVIDENCE_CANVAS_WEIGHTS: Readonly<Record<InkProfileConfig['size'], number>> = {
  thin: 3.5,
  medium: 6,
  thick: 8.5,
};

export function resolveKernelInkPreferences(
  selection: ReturnType<typeof getInkProfileSelection>,
  inputMode: InkSessionInputPreference,
): KernelInkPreferences {
  const allowTouchDraw = inputMode === 'finger';
  const hasCustomProfile = selection.profileId !== null;
  if (!hasCustomProfile) {
    return {
      hasCustomProfile: false,
      profileKey: 'default',
      allowTouchDraw,
      inkPad: { color: '#0F172A', width: 2.5 },
      materialInk: { color: '#C83E37', width: 2.5 },
      evidenceCanvas: { color: '#1d4ed8', weight: 6 },
    };
  }
  const { color, size } = selection.config;
  return {
    hasCustomProfile: true,
    profileKey: `${selection.profileId}:${color}:${size}`,
    allowTouchDraw,
    inkPad: { color: INK_PAD_COLORS[color], width: INK_PAD_WIDTHS[size] },
    materialInk: { color: MATERIAL_INK_COLORS[color], width: MATERIAL_INK_WIDTHS[size] },
    evidenceCanvas: { color: EVIDENCE_CANVAS_COLORS[color], weight: EVIDENCE_CANVAS_WEIGHTS[size] },
  };
}

export function useKernelInkPreferences(): KernelInkPreferences {
  const selection = useSyncExternalStore(
    subscribeInkProfileSelection,
    getInkProfileSelection,
    getInkProfileSelection,
  );
  const inputMode = useSyncExternalStore(
    onSessionInputPreferenceChange,
    getSessionInputPreference,
    getSessionInputPreference,
  );
  return useMemo(() => resolveKernelInkPreferences(selection, inputMode), [selection, inputMode]);
}
