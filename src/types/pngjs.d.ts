/** Minimal typing for pngjs (no bundled types); only the synchronous encoder is used. */
declare module 'pngjs' {
  export interface PngImage { width: number; height: number; data: Buffer }
  export class PNG {
    width: number;
    height: number;
    data: Buffer;
    static sync: {
      write(image: PngImage, options?: Record<string, unknown>): Buffer;
      read(buffer: Buffer, options?: Record<string, unknown>): PNG;
    };
  }
}
