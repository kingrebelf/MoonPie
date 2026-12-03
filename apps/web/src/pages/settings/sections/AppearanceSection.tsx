import { AppearancePanel } from '@moonpie/ui/appearance';

/**
 * Appearance: mode, palette, background, motion, density, corners, text size and custom themes. Open to every role:
 * it only touches the theme store (this browser, plus the signed-in person's own preferences) and no admin route.
 */
export default function AppearanceSection() {
  return <AppearancePanel savedNote="Saved in this browser and in your account, so it follows you when you sign in elsewhere." />;
}
