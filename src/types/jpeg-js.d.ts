declare module 'jpeg-js' {
  export interface RawImageData {
    data: Uint8Array | Buffer;
    width: number;
    height: number;
  }
  export interface BufferRet {
    data: Buffer;
    width: number;
    height: number;
  }
  export function encode(imgData: RawImageData, quality?: number): BufferRet;
}
