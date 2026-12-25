// Labels change presentation only. Native identifiers and evidence stay intact.
export const effortLabel = value => ({ none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高' }[value] || value || '原生默认');
export const modelLabel = value => /^gpt-/i.test(value || '') ? value.replace(/^gpt-/i, 'GPT-').replace(/-sol$/i, ' Sol').replace(/-astra$/i, ' Astra').replace(/-terra$/i, ' Terra') : value || '原生默认';
export function compactModelFacts(value = {}) {
  const actualModel = value.confirmedModel || (value.modelSource === 'runtime' ? value.model : null) || value.recentActual?.confirmedModel;
  const actualEffort = value.confirmedReasoningEffort || (value.reasoningEffortSource === 'runtime' ? value.reasoningEffort : null) ||
    (!actualModel || actualModel === value.recentActual?.confirmedModel ? value.recentActual?.confirmedReasoningEffort : null);
  return [['模型类型', actualModel ? modelLabel(actualModel) : modelLabel(value.requestedModel || value.configuredModel) + '（待确认）'],
    ['档位', actualEffort ? effortLabel(actualEffort) : effortLabel(value.requestedReasoningEffort || value.configuredReasoningEffort) + '（待确认）']];
}

// Current controls describe the saved choice, while transcript facts above
// describe a particular call. Never let an older task overwrite a new choice.
export function currentModelFacts(selection = {}, running) {
  if (running) return compactModelFacts(running);
  const model = selection.configuredModel;
  const effort = selection.configuredReasoningEffort;
  const actual = selection.recentActual || {};
  const same = (!model || actual.confirmedModel === model) &&
    (!effort || actual.confirmedReasoningEffort === effort) &&
    (!selection.selectionSavedAt || actual.observedAt >= selection.selectionSavedAt);
  if (same && actual.confirmedModel) {
    const facts = compactModelFacts({ ...selection, ...actual });
    if (selection.configuredModelName && actual.confirmedModel === model) facts[0][1] = selection.configuredModelName;
    return facts;
  }
  return [['模型类型', (selection.configuredModelName || modelLabel(model)) + '（待下次调用确认）'],
    ['档位', effortLabel(effort) + '（待下次调用确认）']];
}
