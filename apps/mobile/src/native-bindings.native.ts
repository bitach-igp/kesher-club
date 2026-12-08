// The native build of the seam (T-1250): the ONLY file that imports a native module. Metro resolves it on iOS and Android; Vitest and
// the web bundle resolve `native-bindings.ts` and never load this one.
import * as secureStore from 'expo-secure-store';
import { Passkey } from 'react-native-passkey';
import type { NativeBindings } from './native-bindings.ts';

export type { NativeBindings } from './native-bindings.ts';

export function nativeBindings(): NativeBindings | undefined {
  // The library's methods are static on a class; wrap them so `this` and the module's other methods stay behind the seam.
  const passkey = { isSupported: () => Passkey.isSupported(), create: (r: Parameters<typeof Passkey.create>[0]) => Passkey.create(r), get: (r: Parameters<typeof Passkey.get>[0]) => Passkey.get(r) };
  return { secureStore, passkey };
}
