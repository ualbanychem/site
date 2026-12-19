declare module '@orcid/bibtex-parse-js' {
  const parser: {
    toJSON(source: string): Array<{ entryTags?: Record<string, string> }>;
  };
  export default parser;
}
