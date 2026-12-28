import type { Ignore } from "ignore"
import type { readIndexableFile } from "./read-indexable-file"
import type { RooIgnoreController } from "../../../core/ignore/RooIgnoreController"
import type { CacheManager } from "../cache-manager"
import type { ICodeParser, IEmbedder } from "../interfaces"

export interface FilePreparationDependencies {
	workspacePath: string
	ignoreController: Pick<RooIgnoreController, "validateAccess">
	ignoreInstance?: Pick<Ignore, "ignores">
	readFile: typeof readIndexableFile
	cacheManager: Pick<CacheManager, "getHash">
	parser: ICodeParser
	embedder?: Pick<IEmbedder, "createEmbeddings">
}
