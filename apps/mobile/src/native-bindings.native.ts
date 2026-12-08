// The native build of the seam (T-1250): the ONLY file that imports a native module. Metro resolves it on iOS and Android; Vitest and
// the web bundle resolve `native-bindings.ts` and never load this one.
import * as secureStore from 'expo-secure-store';
import type { NativeBindings } from './native-bindings.ts';

export type { NativeBindings } from './native-bindings.ts';

export function nativeBindings(): NativeBindings | undefined {
  return { secureStore };
}
