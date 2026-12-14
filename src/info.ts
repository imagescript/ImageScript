/**
 * ImageType.info(): an image's format, size and frame count, read from its headers without decoding its pixels.
 * Each codec reads its own headers the way its decoder does, so the size is the one Image.decode returns
 */
import * as png from './codecs/png.ts';
import * as jpeg from './codecs/jpeg.ts';
import * as tiff from './codecs/tiff.ts';
import * as webp from './codecs/webp.ts';
import * as gif from './codecs/gif.ts';
import * as tga from './codecs/tga.ts';
import * as bmp from './codecs/bmp.ts';
import * as ico from './codecs/ico.ts';
import * as qoi from './codecs/qoi.ts';
import * as netpbm from './codecs/netpbm.ts';
import * as hdr from './codecs/hdr.ts';
import * as avif from './codecs/avif.ts';
import * as jxl from './codecs/jxl.ts';
import type { ImageTypeName } from './image-type.ts';

/** What {@link ImageType.info} reads from an image's headers */
export interface ImageInfo {
    /** The format, as {@link ImageType.getType} names it */
    format: ImageTypeName;
    /**
     * The width of the image {@link Image.decode} returns with its default options: with the saved orientation applied
     * (a photo taken in portrait is as wide as it shows), the canvas of an animation, the largest image of an icon
     */
    width: number;
    /** The height of the image {@link Image.decode} returns, see {@link ImageInfo.width} */
    height: number;
    /**
     * The number of frames {@link Animation.decode} returns (its {@link Animation.length}): those of animated GIFs,
     * APNGs, WebPs and JPEG XLs, 1 for still images (and for AVIF image sequences, which decode as their first frame)
     */
    frameCount: number;
}

/** A format's headers: the stored size, the orientation (1-8) and the frames */
export interface Header {
    width: number;
    height: number;
    orientation?: number;
    frames?: number;
}

/** Reads a format's headers (the data starts like that format) */
export function readHeader(format: ImageTypeName, d: Uint8Array): Header {
    switch (format) {
        case 'png': return png.info(d);
        case 'jpeg': return jpeg.header(d);
        case 'tiff': return tiff.info(d);
        case 'gif': return gif.info(d);
        case 'webp': return webp.info(d);
        case 'avif': return avif.info(d);
        case 'jxl': return jxl.info(d);
        case 'qoi': return qoi.info(d);
        case 'tga': return tga.info(d);
        case 'pnm': return netpbm.info(d);
        case 'hdr': return hdr.info(d);
        case 'bmp': case 'ico': case 'cur': {
            // (bitmaps can hold a JPEG or PNG and icons PNGs, which decode at their own size, without their orientation)
            const size = format === 'bmp' ? bmp.info(d) : ico.info(d);
            if (!('embedded' in size)) return size;
            const { width, height } = size.embedded === 'png' ? png.info(size.data) : jpeg.header(size.data);
            return { width, height };
        }
    }
}

/** The info from a format's headers, with the size Image.decode returns (the orientation applied) */
export function toInfo(format: ImageTypeName, { width, height, orientation = 1, frames = 1 }: Header): ImageInfo {
    return orientation >= 5 ? { format, width: height, height: width, frameCount: frames } : { format, width, height, frameCount: frames };
}
