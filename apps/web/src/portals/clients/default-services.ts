import { isV22Runtime } from "../runtime-mode";
import { createSubjectScope } from "../subject-scope";
import { createHttpRuntime } from "./http-runtime";
import { createClientServices } from "./services";
import type { ClientServices } from "./service-types";
import { createV22ClientServices } from "./v22-client-services";

/** 外层旧页面兼容实例；L2不得引用此出口，已确认主体使用独立租约创建自己的实例。 */
const legacy = createSubjectScope(
  { type: "student", id: "legacy-host" },
  (input, init) => globalThis.fetch(input, init),
);
const legacyHttp = createHttpRuntime(legacy);
const legacyServices = createClientServices(legacyHttp);
const v22Services = createV22ClientServices(legacyHttp);

function isClientServiceKey(
  obj: ClientServices,
  key: PropertyKey,
): key is keyof ClientServices {
  return key in obj;
}

export const defaultClientServices: ClientServices = new Proxy(legacyServices, {
  get(target, prop) {
    const active = isV22Runtime() ? v22Services : target;
    return isClientServiceKey(active, prop) ? active[prop] : undefined;
  },
});
