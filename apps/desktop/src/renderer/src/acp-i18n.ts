/** ACP labels use the renderer's language; unsupported locales fall back to English. */
const strings = {
  en: { plan: 'Plan', pending: 'Pending', in_progress: 'In progress', completed: 'Completed', action: 'Action', scrollable: 'Scrollable preview', fallback: 'OpenCode requests permission to use a tool.', before: 'Before', after: 'After', incomplete: 'Preview omits important details. Approval is unavailable.', truncated: 'Preview truncated; unchanged context may be omitted.', restart: 'Start a new OpenCode session', warning: "OpenCode runs with your local account's permissions and can access files and run programs. It may not ask about every action. Configure and sign in to the CLI before starting." },
  ru: { plan: 'План', pending: 'Ожидает', in_progress: 'В работе', completed: 'Выполнено', action: 'Действие', scrollable: 'Прокручиваемый предпросмотр', fallback: 'OpenCode запрашивает разрешение на использование инструмента.', before: 'До', after: 'После', incomplete: 'В предпросмотре отсутствуют важные сведения. Разрешение недоступно.', truncated: 'Предпросмотр усечён; неизменённый контекст может быть пропущен.', restart: 'Начать новую сессию OpenCode', warning: 'OpenCode работает с правами вашей учётной записи, может обращаться к файлам и запускать программы. Он может спрашивать разрешение не для каждого действия. Перед запуском настройте CLI и войдите в аккаунт.' },
} as const;
export function acpStrings(locale = typeof navigator === 'undefined' ? 'en' : navigator.language) {
  return locale.toLowerCase().startsWith('ru') ? strings.ru : strings.en;
}
