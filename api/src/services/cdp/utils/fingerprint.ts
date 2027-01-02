import {
  BrowserFingerprintWithHeaders,
  FingerprintGenerator,
  FingerprintGeneratorOptions,
} from "fingerprint-generator";

// Making a generator reads its whole dataset, which takes far longer than making a fingerprint.
let shared: { generator: FingerprintGenerator; defaults: FingerprintGenerator["globalOptions"] };

/** The same as `new FingerprintGenerator(options).getFingerprint()`, but the dataset is read once. */
export function generateFingerprint(
  options: Partial<FingerprintGeneratorOptions>,
): BrowserFingerprintWithHeaders {
  if (!shared) {
    const generator = new FingerprintGenerator();
    shared = { generator, defaults: generator.globalOptions };
  }
  const { generator, defaults } = shared;
  const { screen, mockWebRTC, slim, ...headerOptions } = options;
  // Not as arguments of getFingerprint(), which drops those one by one until something fits.
  generator.globalOptions = { ...defaults, ...headerOptions };
  generator.fingerprintGlobalOptions = { screen, mockWebRTC, slim };
  return generator.getFingerprint();
}
