import { createHash } from 'node:crypto';

const maxBytes = 512 * 1024;
export const productImageBodyLimit = '768kb';

// Store a simple, lossy WebP. Chrome may include an sRGB profile in canvas
// exports, so validate that container separately and discard the profile.
export function parseProductImage(value) {
    if (value === null) return { imageBinary: null, imageVersion: null };
    const invalid = () => new Error('La foto debe ser WebP, de hasta 512 KB y 1200 píxeles por lado');
    if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw invalid();
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length < 31 || bytes.length > maxBytes || bytes.toString('base64') !== value ||
        bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8 ||
        bytes.toString('latin1', 8, 12) !== 'WEBP') throw invalid();

    let offset = 12;
    if (bytes.toString('latin1', offset, offset + 4) === 'VP8X') {
        if (bytes.length < 57 || bytes.readUInt32LE(16) !== 10 || bytes.readUInt32LE(20) !== 0x20 ||
            bytes.toString('latin1', 30, 34) !== 'ICCP') throw invalid();
        const profileSize = bytes.readUInt32LE(34);
        offset = 38 + profileSize + (profileSize % 2);
        if (!profileSize || offset > bytes.length - 19 || (profileSize % 2 && bytes[offset - 1] !== 0)) throw invalid();
    }

    if (bytes.toString('latin1', offset, offset + 4) !== 'VP8 ') throw invalid();
    const size = bytes.readUInt32LE(offset + 4);
    const frameStart = offset + 8;
    const frame = bytes.readUIntLE(frameStart, 3);
    const width = bytes.readUInt16LE(frameStart + 6);
    const height = bytes.readUInt16LE(frameStart + 8);
    if (size < 11 || frameStart + size + (size % 2) !== bytes.length ||
        (size % 2 && bytes.at(-1) !== 0) || (frame & 1) !== 0 || (frame >>> 5) > size - 10 ||
        bytes.readUIntBE(frameStart + 3, 3) !== 0x9d012a ||
        width < 1 || height < 1 || width > 1200 || height > 1200) throw invalid();
    if (offset !== 12 && (bytes.readUIntLE(24, 3) + 1 !== width || bytes.readUIntLE(27, 3) + 1 !== height)) throw invalid();

    const imageBinary = offset === 12 ? bytes : Buffer.concat([bytes.subarray(0, 12), bytes.subarray(offset)]);
    imageBinary.writeUInt32LE(imageBinary.length - 8, 4);
    return { imageBinary, imageVersion: createHash('sha256').update(imageBinary).digest('hex') };
}
