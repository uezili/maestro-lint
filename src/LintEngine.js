const fs = require('fs');
const { parseDocument, LineCounter } = require('yaml');
const { detectMultipleParsingErrors } = require('./YamlError');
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
    const onFlowStartKey = docKeys.find(k => k.toLowerCase() === 'onflowstart');
    const onFlowCompleteKey = docKeys.find(k => k.toLowerCase() === 'onflowcomplete');

    const onFlowStartProp =
      headerDoc.onFlowStart ||
      (onFlowStartKey && headerDoc[onFlowStartKey]);

    const onFlowCompleteProp =
      headerDoc.onFlowComplete ||
      (onFlowCompleteKey && headerDoc[onFlowCompleteKey]);

    if (onFlowStartProp) {
      if (Array.isArray(onFlowStartProp)) {
        errors.push(...commandValidator.validate(onFlowStartProp, text));
      } else {
        const lineNumber =
          typeof onFlowStartProp === 'object' && Object.hasOwn(onFlowStartProp, 'file')
            ? findLineNumber(text, 'file:', onFlowStartKey || 'onFlowStart')
            : findLineNumber(text, onFlowStartKey || 'onFlowStart');
        errors.push(
          new ValidationError('onFlowStart deve ter pelo menos uma propriedade: runFlow.', lineNumber)
        );
      }
    }

    if (onFlowCompleteProp) {
      if (Array.isArray(onFlowCompleteProp)) {
        errors.push(...commandValidator.validate(onFlowCompleteProp, text));
      } else {
        const lineNumber =
          typeof onFlowCompleteProp === 'object' &&
          Object.hasOwn(onFlowCompleteProp, 'file')
            ? findLineNumber(text, 'file:', onFlowCompleteKey || 'onFlowComplete')
            : findLineNumber(text, onFlowCompleteKey || 'onFlowComplete');
        errors.push(
          new ValidationError('onFlowComplete deve ter pelo menos uma propriedade: runFlow.', lineNumber)
        );
      }
    }

    return errors;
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
    const commandPattern = /^\s*-\s+([a-zA-Z]+):/gm;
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
    const propertyPattern = /([a-zA-Z]+):\s*(\w+)?/gm;
    const reportedProps = new Set();
    let match;

    while ((match = propertyPattern.exec(text)) !== null) {
      const beforeMatch = text.substring(Math.max(0, match.index - LIMITS.CONTEXT_WINDOW_BEFORE), match.index);
      if (beforeMatch.includes('-')) {
        continue;
      }

      const propName = match[1];
      const lineNumber = text.substring(0, match.index).split('\n').length;
      const propKey = `${propName}@${lineNumber}`;

      if (reportedProps.has(propKey)) {
        continue;
      }
      reportedProps.add(propKey);

      if (PROPERTY_TYPO_MAP[propName]) {
        errors.push(
          `Linha ${lineNumber}: Propriedade com erro de digitação "${propName}" deveria ser "${PROPERTY_TYPO_MAP[propName]}".`
        );
      }
    }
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
    const summary = firstLine.replace(/\s+at line\s+\d+,\s*column\s+\d+:?$/i, '').trim() || 'Erro de parsing YAML';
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
      const location = this._resolveYamlErrorLocation(primaryError, lineCounter);

      error.name = 'YAMLParseError';
      error.line = location.line;
      error.column = location.column;
      error.yamlDocument = doc;
      throw error;
    }

    this._lastParsedDocument = doc;
    return doc.toJS();
  }

  _resolveYamlErrorLocation(error, lineCounter) {
    if (error.linePos && error.linePos.start) {
      return {
        line: error.linePos.start.line,
        column: error.linePos.start.col
      };
    }

    if (Array.isArray(error.pos) && error.pos.length > 0) {
      const position = lineCounter.linePos(error.pos[0]);
      if (position) {
        return {
          line: position.line,
          column: position.col
        };
      }
    }

    return {
      line: null,
      column: null
    };
  }

  _isSubflow(filePath) {
    const normalizedPath = filePath.replace(/\\/g, '/');
    return SUBFLOW_PATTERN.test(normalizedPath);
  }
}

module.exports = new LintEngine();
