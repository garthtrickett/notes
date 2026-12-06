// What can go wrong on this device, as a union rather than a sentence.
//
// The counterpart to SyncError. Actions report what happened; this file is the
// only place that decides how to say it, so an action never decides presentation
// (parse at the boundary).

export type LocalError =
  | { readonly kind: "readFailed"; readonly cause: string }
  | { readonly kind: "writeFailed"; readonly cause: string }
  | { readonly kind: "forgetFailed"; readonly cause: string }
  | { readonly kind: "imageUnreadable"; readonly cause: string }
  | { readonly kind: "photoImportFailed"; readonly cause: string }
  | { readonly kind: "imageTooBig"; readonly bytes: number }
  | { readonly kind: "mediaTooBig"; readonly bytes: number; readonly limit: number }
  | { readonly kind: "mediaCompressionFailed"; readonly limit: number; readonly cause: string };

// Exhaustive by construction: a new kind stops this compiling, which is the
// whole reason for the union.
export const describeLocal = (error: LocalError): string => {
  switch (error.kind) {
    case "readFailed":
      return "Could not read your notes from this device.";
    case "writeFailed":
      return "Could not save to this device. Your edits are still here, and will be written again shortly.";
    case "forgetFailed":
      return "Could not finish deleting on this device.";
    case "imageUnreadable":
      return "That image could not be read.";
    case "photoImportFailed":
      return "Could not finish receiving the shared photos. Reopen Notes to try again.";
    case "imageTooBig": {
      const mb = (error.bytes / 1_000_000).toFixed(1);
      return `That image is still ${mb} MB after resizing, so it was not added. Git keeps binaries forever.`;
    }
    case "mediaTooBig": {
      const mb = (error.bytes / 1_000_000).toFixed(1);
      const cap = (error.limit / 1_000_000).toFixed(0);
      return `Notes couldn’t fit that ${mb} MB clip under the ${cap} MB limit. Try a shorter clip. Git keeps binaries forever.`;
    }
    case "mediaCompressionFailed": {
      const cap = (error.limit / 1_000_000).toFixed(0);
      return `This device couldn’t compress the clip. Try a compatible clip under ${cap} MB.`;
    }
  }
};
