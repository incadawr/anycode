import { expect, it } from 'vitest';
import { acpStrings } from './acp-i18n.js';
it('localizes plan states and falls back for unsupported languages', () => {
  expect(acpStrings('ru-RU')).toMatchObject({ plan: 'План', pending: 'Ожидает', in_progress: 'В работе', completed: 'Выполнено' });
  expect(acpStrings('ru-RU').scrollable).toBe('Прокручиваемый предпросмотр');
  expect(acpStrings('fr').scrollable).toBe('Scrollable preview');
  expect(acpStrings('fr').plan).toBe('Plan');
});
