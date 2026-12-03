// Library-build entry for the global stylesheet (fonts, tokens, base, components, brand, motion).
// The dist build folds this into the single emitted CSS file. Apps that consume the source import
// '@moonpie/ui/styles.css' instead and never load this module.
import './styles/index.css';
