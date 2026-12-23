import * as firebaseApp from "firebase/app";
import * as firebaseAuth from "firebase/auth";

// Expose the SDK explicitly on the browser global. Do not rely on esbuild's
// --global-name wrapper, which can fail to create the expected window property.
globalThis.GhostPlayFirebase = Object.freeze({
  ...firebaseApp,
  ...firebaseAuth
});
