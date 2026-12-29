import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { expect } from 'vitest';
import original from '../fixtures/edt-chat/reference/subagents.json';
import { compareValues, type Wire } from './edtWire';

export async function compareRun(key: 'requests' | 'controls' | 'lifecycle' | 'polling' | 'earlyStop', sent: Wire[]) {
  const sample = original[key];
  const expected = Array.isArray(sample) ? sample : sample.requests;
  if (process.env.KENT_EDT_DIFF === '1' && process.env.KENT_EDT_REPORT_DIR) {
    const file = path.join(process.env.KENT_EDT_REPORT_DIR, 'runs-' + key + '-diff.json');
    await fs.writeFile(file, JSON.stringify({ requests: sent.length, diff: compareValues(sent, expected, key) }));
  }
  expect(sent).toStrictEqual(expected);
}
