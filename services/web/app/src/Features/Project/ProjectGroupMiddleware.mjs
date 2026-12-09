import { expressify } from '@overleaf/promise-utils'
import {
  parseReq,
  getRawReqInput,
  z,
  zz,
} from '../../infrastructure/Validation.mjs'
import ProjectGroupHandler from './ProjectGroupHandler.mjs'

const schema = z.object({ params: z.object({ Project_id: zz.objectId() }) })

async function useRootProject(req, res, next) {
  const { params } = parseReq(req, schema)
  const rootId = await ProjectGroupHandler.getRootProjectId(params.Project_id)
  // This middleware runs only on shared-management routes, before their auth
  // and validation. Keep the existing route schemas and controllers intact.
  getRawReqInput(req).params.Project_id = rootId.toString()
  next()
}

export default { useRootProject: expressify(useRootProject) }
