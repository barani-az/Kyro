import type { BrowserWindow } from 'electron';

/**
 * The shape of the demo-video recorder, src/shell/demo.ts, which is kept out of the repo. With the file present
 * it is used instead of this; without it the type check still passes, and scripts/build.mjs puts in a stand-in
 * that says the recorder is missing, so only DEMO=1 fails.
 */
export function recordDemo(win: BrowserWindow, framesDir: string, steps: unknown[], project?: string): Promise<{ frames: number; created: string[] }>;
