/** Project/epoch guard shared by asynchronous Studio operations. */
export function captureProjectScope(state, projectScope = null) {
  const scope = projectScope?.get?.() || { projectId: state.projectId, epoch: state.projectEpoch };
  return { projectId: state.projectId, epoch: state.projectEpoch, scopeEpoch: scope.epoch };
}

export function isProjectScopeCurrent(scope, state, projectScope = null) {
  return Boolean(scope && scope.projectId === state.projectId && scope.epoch === state.projectEpoch
    && (!projectScope?.isCurrent || projectScope.isCurrent({ projectId: scope.projectId, epoch: scope.scopeEpoch })));
}
