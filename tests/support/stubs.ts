const savedGlobals = new Map<
  object,
  Map<string, PropertyDescriptor | undefined>
>();
const savedEnv = new Map<string, string | undefined>();

export function stubGlobal(name: string, value: unknown) {
  const targets: object[] = [globalThis];
  if (typeof window !== "undefined" && window !== globalThis)
    targets.push(window);
  for (const target of targets) {
    let saved = savedGlobals.get(target);
    if (!saved) savedGlobals.set(target, (saved = new Map()));
    if (!saved.has(name))
      saved.set(name, Object.getOwnPropertyDescriptor(target, name));
    Object.defineProperty(target, name, {
      configurable: true,
      writable: true,
      value,
    });
  }
}

export function unstubAllGlobals() {
  for (const [target, saved] of savedGlobals)
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else Reflect.deleteProperty(target, name);
    }
  savedGlobals.clear();
}

export function stubEnv(name: string, value: string | undefined) {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

export function unstubAllEnvs() {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
}
