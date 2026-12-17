// Look at a broken file and figure out what kind of damage it has and where
// its sample data probably starts.
import { promises as fsp } from 'fs';
import * as path from 'path';
import type { Analysis, OffsetCandidate } from '../shared/types';
import { fourcc, readAt, readTopAtoms } from './mp4';

const HEAD_SCAN = 4 * 1024 * 1024;

/** Sony real-time metadata packet: 00 1c 01 00 .... f0 01 00 10 (same test untrunc uses). */
export function isSonyRtmd(buf: Buffer, i: number): boolean {
  return (
    i + 12 <= buf.length &&
    buf[i] === 0x00 && buf[i + 1] === 0x1c && buf[i + 2] === 0x01 && buf[i + 3] === 0x00 &&
    buf[i + 8] === 0xf0 && buf[i + 9] === 0x01 && buf[i + 10] === 0x00 && buf[i + 11] === 0x10
  );
}

export function findSonyRtmd(buf: Buffer, from = 0): number {
  for (let i = from; i + 12 <= buf.length; i++) {
    i = buf.indexOf(0x1c, i + 1) - 1;
    if (i < 0) return -1;
    if (isSonyRtmd(buf, i)) return i;
  }
  return -1;
}

const BLOCK = 1024 * 1024;

function isFill(b: Buffer, byte: number): boolean {
  if (!b.length) return false;
  for (let i = 0; i < b.length; i++) if (b[i] !== byte) return false;
  return true;
}

/**
 * Length of the tail that holds only one filler byte (0x00 = preallocated, never written;
 * 0xFF = erased / unreadable flash). Uses a binary search over 1 MB blocks, so even a
 * 40 GB file on a slow USB drive needs only ~20 reads.
 */
export async function fillTail(fh: fsp.FileHandle, size: number): Promise<{ bytes: number; byte?: 0 | 255 }> {
  if (size === 0) return { bytes: 0 };
  const lastStart = Math.max(0, size - BLOCK);
  const last = await readAt(fh, lastStart, size - lastStart);
  const byte = isFill(last, 0) ? 0 : isFill(last, 255) ? 255 : undefined;
  if (byte === undefined) return { bytes: 0 };
  const blocks = Math.ceil(size / BLOCK);
  const blockIsFill = async (i: number) => {
    const st = i * BLOCK;
    return isFill(await readAt(fh, st, Math.min(BLOCK, size - st)), byte);
  };
  // smallest block index k such that block k is filler (assumes the filler is one contiguous tail)
  let lo = 0;
  let hi = blocks - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (await blockIsFill(mid)) hi = mid;
    else lo = mid + 1;
  }
  // sanity check: a few blocks inside the presumed tail must be filler too
  for (let j = 1; j <= 6; j++) {
    const i = lo + Math.floor(((blocks - 1 - lo) * j) / 7);
    if (!(await blockIsFill(i))) {
      // not one contiguous tail: fall back to counting whole filler blocks from the end (max 256 MB)
      let n = 0;
      for (let b = blocks - 1; b >= 0 && n < 256 && (await blockIsFill(b)); b--) n++;
      return { bytes: Math.min(size, n * BLOCK - (blocks * BLOCK - size)), byte };
    }
  }
  // refine inside the block before the tail
  let bytes = size - lo * BLOCK;
  if (lo > 0) {
    const prev = await readAt(fh, (lo - 1) * BLOCK, BLOCK);
    let k = prev.length - 1;
    while (k >= 0 && prev[k] === byte) k--;
    bytes += prev.length - 1 - k;
  }
  return { bytes, byte };
}

function gbOrMb(n: number): string {
  return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} ГБ` : `${Math.round(n / 1024 ** 2)} МБ`;
}

export async function analyzeBroken(filePath: string): Promise<Analysis> {
  const fh = await fsp.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const a: Analysis = {
      path: filePath,
      name: path.basename(filePath),
      size,
      kind: 'empty',
      atoms: [],
      offsetCandidates: [],
      fillTailBytes: 0,
      notes: [],
    };
    if (size < 64) {
      a.notes.push('Файл слишком маленький — данных нет.');
      return a;
    }
    const tail = await fillTail(fh, size);
    a.fillTailBytes = tail.bytes;
    a.fillByte = tail.byte;
    if (a.fillTailBytes >= size - 64) {
      a.notes.push(
        a.fillByte === 255
          ? 'Файл целиком заполнен байтами 0xFF — видеоданных в нём нет. Так выглядит стёртая или непрочитанная флеш-память: попробуйте заново скопировать файл с карты через другой кардридер.'
          : 'Файл целиком состоит из нулей — камера зарезервировала место, но данных нет.',
      );
      return a;
    }

    a.atoms = await readTopAtoms(fh, size);
    const ftyp = a.atoms.find((x) => x.type === 'ftyp');
    if (ftyp) a.ftypBrand = fourcc(await readAt(fh, ftyp.start + 8, 4), 0);
    const head = await readAt(fh, 0, Math.min(size, HEAD_SCAN));

    const cands: OffsetCandidate[] = [];
    const add = (offset: number, source: OffsetCandidate['source']) => {
      if (offset >= 0 && offset < size && !cands.some((c) => c.offset === offset)) cands.push({ offset, source });
    };

    const rtmd = isSonyRtmd(head, 0) ? 0 : findSonyRtmd(head);
    if (rtmd >= 0) a.sonyRtmdAt = rtmd;
    if (rtmd === 0) a.startsWithRtmd = true;

    const moov = a.atoms.find((x) => x.type === 'moov');
    const mdat = a.atoms.find((x) => x.type === 'mdat');
    if (mdat) a.mdat = mdat;

    if (moov && !moov.truncated) {
      a.kind = 'has-moov';
      a.notes.push('В файле есть индекс (moov). Возможно, он не сломан — но попробовать можно.');
    } else if (mdat) {
      a.kind = 'no-moov';
      add(mdat.start + mdat.headerSize, 'mdat-atom');
      a.notes.push('Структура MP4 цела, но нет индекса (moov) — типичная оборванная запись.');
    } else {
      a.kind = 'garbage-header';
      // An 'mdat' fourcc somewhere in the head (header partly written)
      for (let i = head.indexOf('mdat', 4, 'latin1'); i >= 4; i = head.indexOf('mdat', i + 1, 'latin1')) {
        const sz = head.readUInt32BE(i - 4);
        add(i + 4 + (sz === 1 ? 8 : 0), 'mdat-atom');
        if (cands.length > 4) break;
      }
      if (rtmd >= 0) add(rtmd, 'sony-rtmd');
      a.notes.push(
        rtmd === 0
          ? 'Файл начинается сразу с данных Sony, без заголовка — это .RSV после отключения питания (формат новых камер: FX3, FX30, A7 IV и др.).'
          : rtmd > 0
            ? `Заголовок файла не записан (мусор), но с байта ${rtmd} начинаются данные Sony — похоже на .RSV после отключения питания.`
            : 'Заголовок файла не записан или повреждён. Начало данных определим по эталонному файлу.',
      );
    }
    if (a.fillTailBytes > 1024 * 1024) {
      const data = size - a.fillTailBytes;
      const pct = (data / size) * 100;
      a.notes.push(
        a.fillByte === 255
          ? `Данные есть только в первых ${gbOrMb(data)} (${pct < 1 ? pct.toFixed(1) : Math.round(pct)}% файла), дальше ${gbOrMb(a.fillTailBytes)} байтов 0xFF — эта часть стёрта или не прочиталась. Восстановится только начало.`
          : `В конце файла ${gbOrMb(a.fillTailBytes)} нулей — эта часть не была записана.`,
      );
    }
    a.offsetCandidates = cands;
    return a;
  } finally {
    await fh.close();
  }
}

/** Add the reference-layout candidate (where the healthy file's data starts) at the right priority. */
export function withReferenceCandidate(a: Analysis, refDataStart: number): OffsetCandidate[] {
  const list = [...a.offsetCandidates];
  // A file that starts right with Sony rtmd data has no header to re-create: the reference
  // layout guess would only cost an extra (slow) probe.
  if (a.startsWithRtmd) return list;
  if (a.kind === 'garbage-header' && refDataStart > 0 && !list.some((c) => c.offset === refDataStart)) {
    // Same camera usually writes the same header length, so this is the best guess
    // unless we already found a Sony rtmd marker at a different place.
    const pos = list.findIndex((c) => c.source === 'sony-rtmd');
    list.splice(pos >= 0 ? pos + 1 : 0, 0, { offset: refDataStart, source: 'reference-layout' });
  }
  return list;
}
