// The relay executable built by scripts/build-native-tls-relay.ts. The compiled
// cli carries it as an embedded file; in a source checkout this is the built file.
import relayBinary from "./native/tls-relay.bin" with { type: "file" };

export const relayBinaryPath: string = relayBinary;
