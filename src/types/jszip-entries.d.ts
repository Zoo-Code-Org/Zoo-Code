declare module "jszip/lib/zipEntries" {
	class ZipEntries {
		files: unknown[]
		reader: { readData(size: number): unknown }
		constructor(options: { decodeFileName: (bytes: Uint8Array) => string })
		prepareReader(data: Buffer): void
		readEndOfCentral(): void
		readCentralDir(): void
	}

	export = ZipEntries
}
