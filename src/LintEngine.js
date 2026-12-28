const fs = require('fs');
const { parseDocument, LineCounter } = require('yaml');
const { detectMultipleParsingErrors, getErrorLocation } = require('./YamlError');
const ErrorSeverityConverter = require('./ErrorSeverityConverter');
const ValidationError = require('./validators/ValidationError');
const ConfigManager = require('./ConfigManager');
const RuleDetector = require('./RuleDetector');
const { VALID_COMMANDS, LIMITS, PROPERTY_TYPO_MAP } = require('./constants');
const { findLineNumber, findSimilarString } = require('./helpers');
const commandValidator = require('./validators/CommandValidator');
const headerValidator = require('./validators/HeaderValidator');
const IndentationValidator = require('./validators/IndentationValidator');
const FilePathValidator = require('./validators/FilePathValidator');

const SUBFLOW_PATTERN = /\/subflows\//;

class LintEngine {
  /**
   * Valida um arquivo YAML de teste Maestro
   * @param {string} filePath - Caminho do arquivo a validar
   * @returns {string[]} Array de erros encontrados
   */
  lint(filePath) {
    const text = fs.readFileSync(filePath, 'utf8');
    const errors = [];
    const isSubflowFile = this._isSubflow(filePath);

    if (!text.includes('appId:')) {
      errors.push('Parâmetro appId ausente.');
    }

    const docs = text.split('---');
    if (docs.length < 1) {
      errors.push('Arquivo YAML vazio ou inválido.');
      return errors;
    }

    let headerDoc = null;
    let hasParsingError = false;

    try {
      headerDoc = this._parseYaml(docs[0]);

      if (!headerDoc) {
        errors.push('Arquivo YAML vazio ou inválido.');
        hasParsingError = true;
      }
    } catch (error) {
      errors.push(...this._handleParsingError(error, text, 0));
      hasParsingError = true;
      headerDoc = null;
    }

    try {
      if (headerDoc && !hasParsingError) {
        if (!isSubflowFile) {
          errors.push(...this._validateHeader(headerDoc, text));
        }
        errors.push(...this._validateFlowCommands(headerDoc, text));
      }

      errors.push(...this._validateCommandsSection(docs, text, hasParsingError));

      errors.push(...this._validateIndentation(text));
      errors.push(...this._validateFilePaths(text, filePath));
    } catch (error) {
      errors.push(`Erro ao processar arquivo: ${error.message}`);
    }

    return errors.map(error => {
      if (typeof error === 'string') {
        return ErrorSeverityConverter.convert(error, 'command', 'invalidCommand');
      }
      if (error instanceof ValidationError) {
        const { category, ruleType } = RuleDetector.detect(error.message);
        const severity = ConfigManager.getSeverity(category, ruleType);
        error.severity = severity;
        error.ruleCategory = category;
        error.ruleType = ruleType;
      }
      return error;
    });
  }

  /**
   * Valida o cabeçalho do arquivo
   * @private
   */
  _validateHeader(headerDoc, text) {
    return headerValidator.validate(headerDoc, text);
  }

  /**
   * Valida comandos do flow (onFlowStart, onFlowComplete)
   * @private
   */
  _validateFlowCommands(headerDoc, text) {
    const errors = [];
    const docKeys = Object.keys(headerDoc);

    for (const flowName of ['onFlowStart', 'onFlowComplete']) {
      const flowKey = docKeys.find(key => key.toLowerCase() === flowName.toLowerCase());
      const flowCommand = headerDoc[flowName] || (flowKey && headerDoc[flowKey]);
      errors.push(...this._validateFlowCommand(flowCommand, flowName, flowKey || flowName, text));
    }

    return errors;
  }

  _validateFlowCommand(flowCommand, flowName, flowKey, text) {
    if (!flowCommand) {
      return [];
    }

    if (Array.isArray(flowCommand)) {
      return commandValidator.validate(flowCommand, text);
    }

    const lineNumber =
      typeof flowCommand === 'object' && Object.hasOwn(flowCommand, 'file')
        ? findLineNumber(text, 'file:', flowKey)
        : findLineNumber(text, flowKey);
    return [
      new ValidationError(
        `${flowName} deve ter pelo menos uma propriedade: runFlow.`,
        lineNumber
      )
    ];
  }

  _validateCommandsSection(docs, text, hasParsingError) {
    const errors = [];

    if (docs.length > 1) {
      try {
        const commandsDoc = this._normalizeDocumentSection(docs[1]);
        const commands = this._parseYaml(commandsDoc.content);
        if (Array.isArray(commands)) {
          errors.push(...commandValidator.validate(commands, text));
        }
      } catch (commandError) {
        const commandsLineOffset = this._getCommandsLineOffset(docs[0]);
        errors.push(...this._handleParsingError(commandError, text, commandsLineOffset));
        this._validateCommandsByPattern(text, errors);
      }
    }

    if (hasParsingError && docs.length === 1) {
      this._validateCommandsByPattern(text, errors);
    }

    return errors;
  }

  _validateCommandsByPattern(text, errors) {
    this._validateCommandsPattern(text, errors);
    this._validatePropertiesPattern(text, errors);
  }

  _validateCommandsPattern(text, errors) {
    const commandPattern = /^[ \t]*-[ \t]+([a-zA-Z]+):/gm;
    let match;

    while ((match = commandPattern.exec(text)) !== null) {
      const commandName = match[1];
      const lineNumber = text.substring(0, match.index).split('\n').length + 1;

      if (VALID_COMMANDS.includes(commandName)) {
        continue;
      }

      const similar = VALID_COMMANDS.find(cmd => cmd.toLowerCase() === commandName.toLowerCase());

      if (similar) {
        errors.push(`Linha ${lineNumber}: Comando com sintaxe incorreta "${commandName}" deveria ser "${similar}".`);
      } else {
        const closeMatch = findSimilarString(commandName, VALID_COMMANDS);

        if (closeMatch) {
          errors.push(`Linha ${lineNumber}: comando inválido "${commandName}", correto: "${closeMatch}"?`);
        } else {
          errors.push(`Linha ${lineNumber}: comando inválido: "${commandName}".`);
        }
      }
    }
  }

  _validatePropertiesPattern(text, errors) {
    const reportedProps = new Set();
    let index = 0;
    let lineNumber = 1;

    while (index < text.length) {
      const property = this._findPropertyToken(text, index);

      if (property.name) {
        this._reportPropertyTypo(text, property.name, index, lineNumber, reportedProps, errors);
      } else if (text[index] === '\n') {
        lineNumber++;
      }
      index = property.nextIndex;
    }
  }

  _findPropertyToken(text, start) {
    if (!this._isAsciiLetter(text.codePointAt(start))) {
      return { name: null, nextIndex: start + 1 };
    }

    let end = start;
    while (this._isAsciiLetter(text.codePointAt(end))) {
      end++;
    }

    if (text[end] !== ':') {
      return { name: null, nextIndex: end };
    }

    let nextIndex = end + 1;
    while (text[nextIndex] === ' ' || text[nextIndex] === '\t') {
      nextIndex++;
    }
    while (this._isWordCharacter(text.codePointAt(nextIndex))) {
      nextIndex++;
    }

    return { name: text.slice(start, end), nextIndex };
  }

  _reportPropertyTypo(text, propName, index, lineNumber, reportedProps, errors) {
    const beforeMatch = text.substring(
      Math.max(0, index - LIMITS.CONTEXT_WINDOW_BEFORE),
      index
    );
    const propKey = `${propName}@${lineNumber}`;

    if (beforeMatch.includes('-') || reportedProps.has(propKey)) {
      return;
    }
    reportedProps.add(propKey);

    const expectedProperty = PROPERTY_TYPO_MAP[propName];
    if (expectedProperty) {
      errors.push(
        `Linha ${lineNumber}: Propriedade com erro de digitação "${propName}" deveria ser "${expectedProperty}".`
      );
    }
  }

  _isAsciiLetter(characterCode) {
    return (
      (characterCode >= 65 && characterCode <= 90) ||
      (characterCode >= 97 && characterCode <= 122)
    );
  }

  _isWordCharacter(characterCode) {
    return (
      this._isAsciiLetter(characterCode) ||
      (characterCode >= 48 && characterCode <= 57) ||
      characterCode === 95
    );
  }

  _validateIndentation(text) {
    return IndentationValidator.validate(text);
  }

  _validateFilePaths(text, currentFilePath) {
    return FilePathValidator.validate(text, currentFilePath);
  }

  _handleParsingError(error, text, lineOffset = 0) {
    const errors = [];

    if (error && typeof error === 'object' && error.line !== undefined) {
      const absoluteLine = typeof error.line === 'number' ? error.line + lineOffset : error.line;
      const { diagram } = this._sanitizeYamlErrorMessage(error.message);
      const location = `Linha ${absoluteLine}`;
      const baseMessage = `Erro de parsing YAML: ${location}`;
      errors.push(diagram ? `${baseMessage}\n\n${diagram}` : baseMessage);
      return errors;
    }

    const parsingErrors = detectMultipleParsingErrors(text);

    if (parsingErrors.length > 0) {
      parsingErrors.forEach(err => {
        const lines = err.split('\n');
        const diagram = lines.slice(1).join('\n');

        if (diagram.trim()) {
          errors.push(`Erro de indentação:${diagram}`);
        } else {
          errors.push(`Erro de indentação: ${lines[0]}`);
        }
      });
    } else {
      errors.push(`Erro na indentação do comando: ${error.message}`);
    }

    return errors;
  }

  _normalizeDocumentSection(docText) {
    if (typeof docText !== 'string') {
      return { content: '' };
    }

    if (docText.startsWith('\r\n')) {
      return { content: docText.slice(2) };
    }

    if (docText.startsWith('\n')) {
      return { content: docText.slice(1) };
    }

    return { content: docText };
  }

  _getCommandsLineOffset(headerDocText) {
    if (typeof headerDocText !== 'string' || headerDocText.length === 0) {
      return 0;
    }

    return headerDocText.split('\n').length;
  }

  _sanitizeYamlErrorMessage(message) {
    if (typeof message !== 'string') {
      return {
        summary: 'Erro de parsing YAML',
        diagram: ''
      };
    }

    const lines = message.split('\n');
    const firstLine = (lines.shift() || '').trim();
    const summary = this._stripYamlErrorLocation(firstLine) || 'Erro de parsing YAML';
    const diagram = lines.join('\n').trim();

    return {
      summary,
      diagram
    };
  }

  _parseYaml(text) {
    const lineCounter = new LineCounter();
    const doc = parseDocument(text, { lineCounter });

    if (doc.errors.length > 0) {
      const primaryError = doc.errors[0];
      const error = new Error(primaryError.message || 'Erro de parsing YAML');
      const location = getErrorLocation(primaryError, lineCounter);

      error.name = 'YAMLParseError';
      error.line = location.line;
      error.column = location.column;
      error.yamlDocument = doc;
      throw error;
    }

    this._lastParsedDocument = doc;
    return doc.toJS();
  }

  _stripYamlErrorLocation(message) {
    const marker = 'at line';
    const lowerMessage = message.toLowerCase();
    const markerIndex = lowerMessage.lastIndexOf(marker);

    if (markerIndex <= 0 || !this._isHorizontalWhitespace(message[markerIndex - 1])) {
      return message;
    }

    let index = markerIndex + marker.length;
    let whitespaceCount = 0;
    while (this._isHorizontalWhitespace(message[index])) {
      index++;
      whitespaceCount++;
    }
    if (whitespaceCount === 0) {
      return message;
    }

    const lineStart = index;
    while (this._isDigit(message[index])) {
      index++;
    }
    if (index === lineStart || message[index] !== ',') {
      return message;
    }

    index++;
    while (this._isHorizontalWhitespace(message[index])) {
      index++;
    }
    if (lowerMessage.slice(index, index + 6) !== 'column') {
      return message;
    }

    index += 6;
    while (this._isHorizontalWhitespace(message[index])) {
      index++;
    }

    const columnStart = index;
    while (this._isDigit(message[index])) {
      index++;
    }
    if (index === columnStart) {
      return message;
    }

    if (message[index] === ':') {
      index++;
    }

    return index === message.length ? message.slice(0, markerIndex).trimEnd() : message;
  }

  _isHorizontalWhitespace(character) {
    return character === ' ' || character === '\t';
  }

  _isDigit(character) {
    return character >= '0' && character <= '9';
  }

  _isSubflow(filePath) {
    const normalizedPath = filePath.replace(/\\/g, '/');
    return SUBFLOW_PATTERN.test(normalizedPath);
  }
}

module.exports = new LintEngine();
