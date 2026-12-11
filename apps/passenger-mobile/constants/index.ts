import google from "@/assets/icons/google.png";
import marker from "@/assets/icons/marker.png";
import selectedMarker from "@/assets/icons/selected-marker.png";
import authStreet from "@/assets/images/photos/auth-street.jpg";
import onboardingArrive from "@/assets/images/photos/onboarding-arrive.jpg";
import onboardingNight from "@/assets/images/photos/onboarding-night.jpg";
import onboardingRelax from "@/assets/images/photos/onboarding-relax.jpg";

/*
 * Photography: Unsplash License (free commercial use, no attribution required).
 * onboarding-arrive: Bruno BD · onboarding-relax: Эмин Мамедов ·
 * onboarding-night: Ronan Furuta · auth-street: Egor Myznik.
 */
export const images = {
  onboardingArrive,
  onboardingRelax,
  onboardingNight,
  authStreet,
};

/** Raster icons that stay raster: brand logos and the map's car markers. Everything else is the Icon component. */
export const icons = {
  google,
  marker,
  selectedMarker,
};
