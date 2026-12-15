// Language of the strings produced by the desktop shell (dialogs, menus, bridge errors, device chooser).
// Starts as Chinese (which is also what the unit tests assert on); main.js sets it from the system locale at
// startup and then follows the language the web app reports over IPC.
let lang = 'zh'

const setLang = (next) => {
  lang = next === 'en' ? 'en' : 'zh'
  return lang
}
const getLang = () => lang
/** Pick the Chinese or English wording for the current shell language. */
const L = (zh, en) => (lang === 'en' ? en : zh)

module.exports = { setLang, getLang, L }
