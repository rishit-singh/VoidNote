import "server-only";

import commands from "./commands";
import read from "./read";

export type { HistoryInput } from "./read";

const ask = { read, commands };

export default ask;
