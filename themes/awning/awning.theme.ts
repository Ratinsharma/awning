// The awning theme. `astryx experimental theme editor` wrote this file once and never changes it again.
// The checked settings live in awning.settings.json and the generated awning.settings.ts;
// change them with `astryx experimental theme editor set awning ...`. Add your own changes below: they win over the settings.
import {defineTheme} from '@astryxdesign/core/theme';
import {awningSettings} from './awning.settings';

export const awningTheme = defineTheme({
  extends: awningSettings,
  name: 'awning',
});
