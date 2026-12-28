/* eslint-disable
    max-len,
    no-unused-vars,
*/
// TODO: This file was created by bulk-decaffeinate.
// Fix any style issues and re-enable lint.
/*
 * decaffeinate suggestions:
 * DS101: Remove unnecessary use of Array.from
 * DS102: Remove unnecessary code created because of implicit returns
 * Full docs: https://github.com/decaffeinate/decaffeinate/blob/master/docs/suggestions.md
 */
import Settings from '@overleaf/settings'
import Metrics from '@overleaf/metrics'
import RedisWrapper from '../../infrastructure/RedisWrapper.mjs'
import os from 'node:os'
import crypto from 'node:crypto'
import ProjectGroupHandler from '../Project/ProjectGroupHandler.mjs'
import logger from '@overleaf/logger'
let EditorRealTimeController
const rclient = RedisWrapper.client('pubsub')

const HOST = os.hostname()
const RND = crypto.randomBytes(4).toString('hex') // generate a random key for this process
let COUNT = 0

const SHARED_EVENTS = new Set([
  'projectNameUpdated',
  'compilerUpdated',
  'spellCheckLanguageUpdated',
  'project:membership:changed',
  'project:collaboratorAccessLevel:changed',
  'project:publicAccessLevel:changed',
  'userRemovedFromProject',
])

export default EditorRealTimeController = {
  emitToRoom(roomId, message, ...payload) {
    if (roomId !== 'all' && SHARED_EVENTS.has(message)) {
      const delivery = ProjectGroupHandler.getProjectIds(roomId).then(ids =>
        Promise.all(
          ids.map(id => this.emitToSingleRoom(id, message, ...payload))
        )
      )
      // Some legacy callers are fire-and-forget. Keep their errors observable;
      // awaited callers still receive the rejection and must not report success.
      delivery.catch(err =>
        logger.error(
          { err, roomId, message },
          'Failed to deliver shared project event'
        )
      )
      return delivery
    }
    return this.emitToSingleRoom(roomId, message, ...payload)
  },

  emitToSingleRoom(roomId, message, ...payload) {
    // create a unique message id using a counter
    const messageId = `web:${HOST}:${RND}-${COUNT++}`
    let channel
    if (roomId === 'all' || !Settings.publishOnIndividualChannels) {
      channel = 'editor-events'
    } else {
      channel = `editor-events:${roomId}`
    }
    const blob = JSON.stringify({
      room_id: roomId,
      message,
      payload,
      _id: messageId,
    })
    Metrics.summary('redis.publish.editor-events', blob.length, {
      status: message,
    })
    return rclient.publish(channel, blob)
  },

  emitToAll(message, ...payload) {
    return this.emitToRoom('all', message, ...Array.from(payload))
  },
}
