// Archiver 8 ships no declarations; type only the API used by the ZIP plugin.
// tsconfig.node.json includes this file through its existing vite.config.* glob.
declare module 'archiver' {
  import { Transform } from 'node:stream'
  import type { ZlibOptions } from 'node:zlib'

  export class ZipArchive extends Transform {
    constructor(options?: { zlib?: ZlibOptions })
    pointer(): number
    file(path: string, data: { name: string }): this
    directory(path: string, destination: string): this
    finalize(): Promise<void>
  }
}
