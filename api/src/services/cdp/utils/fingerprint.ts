import {
  BrowserFingerprintWithHeaders,
  FingerprintGenerator,
  FingerprintGeneratorOptions,
} from "fingerprint-generator";

// Making a generator reads its whole dataset, which takes far longer than making a fingerprint.
let generator: FingerprintGenerator | undefined;

/** Throws if the dataset has nothing that fits. */
export function generateFingerprint(
  options: Partial<FingerprintGeneratorOptions>,
): BrowserFingerprintWithHeaders {
  generator ??= new FingerprintGenerator();
  // Without "strict", options that are given here, and not to the constructor, would be dropped
  // one by one until something fits, such as another browser.
  return generator.getFingerprint({ ...options, strict: true });
}
