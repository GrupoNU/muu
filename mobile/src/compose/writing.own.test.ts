import { OwnDisk } from "../test/ownBench";
import { SendingBench } from "../test/writing";

/** Every test of the engine again, over the databases of the phone (docs/specs/L2-mobile-store.md §15, 9). */
SendingBench.disks = (bench) => new OwnDisk(bench);

// After the line above, and not before it as an import would be.
jest.requireActual("./writing.test");
