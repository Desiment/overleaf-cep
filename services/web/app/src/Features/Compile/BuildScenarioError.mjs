// Handled explicitly by the scenario and compile HTTP controllers. The generic
// web error handler does not interpret an arbitrary Error.status property.
export class BuildScenarioError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'BuildScenarioError'
    this.status = status
  }
}
