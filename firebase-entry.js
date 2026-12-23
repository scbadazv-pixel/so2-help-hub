import * as firebaseApp from "firebase/app";
import * as firebaseAuth from "firebase/auth";

// Expose the SDK explicitly on the browser global. Do not rely on esbuild's
// --global-name wrapper, which can fail to create the expected window property.
const ghostPlayFirebaseSdk = Object.freeze({
  ...firebaseApp,
  ...firebaseAuth
});
// Assign explicitly to the browser window as well as the global scope.
if (typeof window !== "undefined") window.GhostPlayFirebase = ghostPlayFirebaseSdk;
globalThis.GhostPlayFirebase = ghostPlayFirebaseSdk;
