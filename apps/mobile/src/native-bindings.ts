// The web and test build of the native seam (T-1250): no native modules, so it answers `undefined` and `createRootDeps` falls back to
// the in-memory session over localStorage. Metro picks `native-bindings.native.ts` instead on iOS and Android, which is the only file
// that imports a native module. Importers write the path without an extension so Metro can choose; Vitest and the web bundle get this one.
//
// Later native cards add their module to `NativeBindings` (`device`, `push`) in this file and the native one, in turn.
import type { NativePasskeyModule } from './native-passkeys.ts';
import type { SecureKeyStore } from './secure-session.ts';

export interface NativeBindings {
  secureStore: SecureKeyStore;
  /** The platform passkey API (T-1252): AuthenticationServices on iOS, Credential Manager on Android. */
  passkey: NativePasskeyModule;
}

export function nativeBindings(): NativeBindings | undefined {
  return undefined;
}
