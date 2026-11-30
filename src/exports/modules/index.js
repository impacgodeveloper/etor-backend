// Registry of exportable modules. Adding a report = one new file here; the engine, queue, worker, APIs and
// storage never change. A module declares its columns, filter validation, SQL and who may export it.
import { paymentsModule } from "./payments.js";

const MODULES = new Map([[paymentsModule.name, paymentsModule]]);

export const getExportModule = (name) => (typeof name === "string" ? MODULES.get(name) : undefined);
export const listExportModules = () => [...MODULES.values()].map((m) => ({ name: m.name, label: m.label }));
