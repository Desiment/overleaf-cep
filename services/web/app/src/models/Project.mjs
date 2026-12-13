import mongoose from '../infrastructure/Mongoose.mjs'
import _ from 'lodash'
import settings from '@overleaf/settings'
import { FolderSchema } from './Folder.mjs'
import Errors from '../Features/Errors/Errors.js'

const ConcreteObjectId = mongoose.Types.ObjectId
const { Schema } = mongoose
const { ObjectId } = Schema

const DeletedDocSchema = new Schema({
  name: String,
  deletedAt: { type: Date },
})

export const ProjectSchema = new Schema(
  {
    name: { type: String, default: 'new project' },
    lastUpdated: {
      type: Date,
      default() {
        return new Date()
      },
    },
    lastUpdatedBy: { type: ObjectId, ref: 'User' },
    lastOpened: { type: Date },
    active: { type: Boolean, default: true },
    readOnly: { type: Boolean, default: false },
    owner_ref: { type: ObjectId, ref: 'User' },
    // Present only on internal storage projects for additional GitHub branches.
    githubSyncRootProjectId: {
      type: ObjectId,
      ref: 'Project',
      index: true,
      sparse: true,
    },
    collaberator_refs: [{ type: ObjectId, ref: 'User' }],
    reviewer_refs: [{ type: ObjectId, ref: 'User' }],
    readOnly_refs: [{ type: ObjectId, ref: 'User' }],
    pendingEditor_refs: [{ type: ObjectId, ref: 'User' }],
    pendingReviewer_refs: [{ type: ObjectId, ref: 'User' }],
    editAccessRequests: [
      {
        userId: { type: ObjectId, ref: 'User' },
        privilegeLevel: { type: String },
        requestedAt: { type: Date, default: () => new Date() },
      },
    ],
    rootDoc_id: { type: ObjectId },
    rootFolder: [FolderSchema],
    // Retained dependency boundaries after GitHub unlink; no repository/group
    // identity or credentials. Sources remain read-only, including empty roots.
    readOnlyDependencyPaths: { type: [String], default: undefined },
    // Pinned top-level dependencies survive copying/unlinking independently of
    // Sync state. parentRepo resolves original relative URLs, not an active link.
    readOnlyDependencies: {
      type: [new Schema({ path: String, repo: String, commit: String, parentRepo: String }, { _id: false })],
      default: undefined,
    },
    mainBibliographyDoc_id: { type: ObjectId },
    version: { type: Number }, // incremented for every change in the project structure (folders and filenames)
    publicAccesLevel: { type: String, default: 'private' },
    compiler: { type: String, default: settings.defaultLatexCompiler },
    // Definitions and per-user choices follow the logical project's authority.
    buildSettings: {
      type: new Schema({
        version: Number,
        scenarios: [new Schema({ id: String, name: String, script: String, outputdir: String, auxdir: String }, { _id: false })],
      }, { _id: false }),
      default: undefined,
    },
    buildSelections: { type: Map, of: String, default: undefined },
    spellCheckLanguage: { type: String, default: 'en' },
    deletedByExternalDataSource: { type: Boolean, default: false },
    description: { type: String, default: '' },
    archived: { type: Schema.Types.Mixed },
    trashed: [{ type: ObjectId, ref: 'User' }],
    deletedDocs: [DeletedDocSchema],
    imageName: { type: String },
    png2pdf: { type: Boolean },
    brandVariationId: { type: String },
    track_changes: { type: Object },
    tokens: {
      readOnly: {
        type: String,
        index: {
          unique: true,
          partialFilterExpression: { 'tokens.readOnly': { $exists: true } },
        },
      },
      readAndWrite: {
        type: String,
        index: {
          unique: true,
          partialFilterExpression: { 'tokens.readAndWrite': { $exists: true } },
        },
      },
      readAndWritePrefix: {
        type: String,
        index: {
          unique: true,
          partialFilterExpression: {
            'tokens.readAndWritePrefix': { $exists: true },
          },
        },
      },
    },
    tokenAccessReadOnly_refs: [{ type: ObjectId, ref: 'User' }],
    tokenAccessReadAndWrite_refs: [{ type: ObjectId, ref: 'User' }],
    fromV1TemplateId: { type: Number },
    fromV1TemplateVersionId: { type: Number },
    overleaf: {
      id: { type: Number },
      imported_at_ver_id: { type: Number },
      token: { type: String },
      read_token: { type: String },
      history: {
        id: { type: Schema.Types.Mixed },
        display: { type: Boolean },
        upgradedAt: { type: Date },
        allowDowngrade: { type: Boolean },
        zipFileArchivedInProject: { type: Boolean },
        rangesSupportEnabled: { type: Boolean },
        otMigrationStage: { type: Number },
        lastResyncedAt: { type: Date },
      },
      isDebugCopyOf: { type: ObjectId },
    },
    collabratecUsers: [
      {
        user_id: { type: ObjectId, ref: 'User' },
        collabratec_document_id: { type: String },
        collabratec_privategroup_id: { type: String },
        added_at: {
          type: Date,
          default() {
            return new Date()
          },
        },
      },
    ],
    deferredTpdsFlushCounter: { type: Number },
    referenceFormat: { type: String },
  },
  { minimize: false }
)

ProjectSchema.statics.getProject = function (projectOrId, fields, callback) {
  if (projectOrId._id != null) {
    callback(null, projectOrId)
  } else {
    try {
      // eslint-disable-next-line no-new
      new ConcreteObjectId(projectOrId.toString())
    } catch (e) {
      return callback(new Errors.NotFoundError(e.message))
    }
    this.findById(projectOrId, fields, callback)
  }
}

function applyToAllFilesRecursivly(folder, fun) {
  _.forEach(folder.fileRefs, file => fun(file))
  _.forEach(folder.folders, folder => applyToAllFilesRecursivly(folder, fun))
}
ProjectSchema.statics.applyToAllFilesRecursivly = applyToAllFilesRecursivly

export const Project = mongoose.model('Project', ProjectSchema)
