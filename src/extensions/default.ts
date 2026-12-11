import { ExtensionRegistry } from './registry.js'
import { projectBAccess } from './builtin/project-b-access.js'

export const createDefaultRegistry = () => { const r = new ExtensionRegistry(); r.register(projectBAccess); return r }
export const defaultRegistry = createDefaultRegistry()
