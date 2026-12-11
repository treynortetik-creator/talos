/** Expand synthetic link targets only when building import input. */
export const wikiLink = (target: string): string => `[[${target}]]`;
export const renderLinks = (template: string): string => template.replace(/\{\{link:([^}\n]+)\}\}/g, (_, target: string) => wikiLink(target));
