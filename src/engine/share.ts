import { type SaveFile, parseSave } from './persistence';

/**
 * Cities in a link: the save file is compressed with the platform's DEFLATE (CompressionStream,
 * available in browsers and Node 18+) and written in base64url into the URL fragment, so sharing
 * needs no server and the city never leaves the two browsers involved.
 */
export const SHARE_PARAM = 'city';

const toBase64Url = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64Url = (text: string): Uint8Array => {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** Rounds coordinates and drops what a link does not need, to keep links short. */
function compact(save: SaveFile): unknown {
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return {
    ...save,
    network: {
      ...save.network,
      nodes: save.network.nodes.map((n) => ({ ...n, x: r1(n.x), y: r1(n.y) })),
      roads: save.network.roads.map((r) => ({ ...r, quality: Math.round(r.quality * 100) / 100 })),
    },
  };
}

export async function encodeCity(save: SaveFile): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(compact(save)));
  if (typeof CompressionStream === 'undefined') return `j${toBase64Url(json)}`;
  return `z${toBase64Url(await pipe(json, new CompressionStream('deflate-raw')))}`;
}

export async function decodeCity(code: string): Promise<SaveFile> {
  const kind = code[0];
  const bytes = fromBase64Url(code.slice(1));
  let json: Uint8Array;
  if (kind === 'z') json = await pipe(bytes, new DecompressionStream('deflate-raw'));
  else if (kind === 'j') json = bytes;
  else throw new Error('Unknown city link format');
  return parseSave(new TextDecoder().decode(json));
}

/** Extracts the city code from a URL fragment such as `#city=z...`. */
export function cityCodeFromHash(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const code = params.get(SHARE_PARAM);
  return code && code.length > 2 ? code : null;
}
