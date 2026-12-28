const { parseDocument, LineCounter } = require('yaml');
const { LIMITS } = require('./constants');

function getErrorLocation(error, lineCounter) {
  if (error.linePos?.start) {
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

/**
 * Detecta erros em um documento YAML específico com múltiplas tentativas
 * @param {string} docText - Conteúdo do documento YAML
 * @param {number} lineOffset - Offset de linha para ajustar numeração
 * @returns {string[]} Array de erros encontrados
 */
function detectErrorsInDocument(docText, lineOffset = 0) {
  const errors = [];
  let currentText = docText;
  let iterations = 0;
  const problemLines = new Set();
  const reportedLines = new Set();

  while (iterations < LIMITS.MAX_YAML_PARSE_ITERATIONS) {
    iterations++;

    const lineCounter = new LineCounter();
    const doc = parseDocument(currentText, { lineCounter });

    if (doc.errors.length === 0) {
      break;
    }

    const error = doc.errors[0];
    const errorMsg = error.message || 'Erro de parsing YAML';
    const location = getErrorLocation(error, lineCounter);
    const actualLine = location.line !== null ? location.line + lineOffset : null;

    const isParsingError =
      errorMsg.toLowerCase().includes('indentation') ||
      errorMsg.toLowerCase().includes('mapping') ||
      errorMsg.toLowerCase().includes('sequence') ||
      errorMsg.toLowerCase().includes('expected') ||
      errorMsg.toLowerCase().includes('bad');

    if (!isParsingError) {
      break;
    }

    const alreadyReported = actualLine !== null && reportedLines.has(actualLine);
    let adjustedError = errorMsg;

    if (actualLine !== null) {
      const locationText =
        location.column !== null
          ? `Linha ${actualLine}, coluna ${location.column}`
          : `Linha ${actualLine}`;
      adjustedError = `${locationText}: ${errorMsg}`;
    }

    if (!alreadyReported) {
      errors.push(adjustedError);
      if (actualLine !== null) {
        reportedLines.add(actualLine);
      }
    }

    if (location.line !== null) {
      const lines = currentText.split('\n');
      const problemLineNum = location.line - 1;

      if (problemLineNum >= 0 && problemLineNum < lines.length && !problemLines.has(problemLineNum)) {
        const baseIndent = (lines[problemLineNum].match(/^(\s*)/) || ['', ''])[1].length;
        let endLine = problemLineNum + 1;
        while (endLine < lines.length) {
          const line = lines[endLine];
          if (!line.trim()) {
            endLine++;
            continue;
          }
          const indent = (line.match(/^(\s*)/) || ['', ''])[1].length;
          if (indent > baseIndent) {
            endLine++;
            continue;
          }
          break;
        }

        for (let i = problemLineNum; i < endLine; i++) {
          problemLines.add(i);
        }
        lines.splice(problemLineNum, endLine - problemLineNum);
        currentText = lines.join('\n');
      } else {
        break;
      }
    } else {
      break;
    }
  }

  return errors;
}

/**
 * Captura TODOS os erros de parsing da biblioteca yaml
 * Trata documento de header e comandos separadamente
 * @param {string} text - Conteúdo do arquivo YAML completo
 * @returns {string[]} Array de TODOS os erros de indentação encontrados
 */
function detectMultipleParsingErrors(text) {
  const errors = [];
  const docs = text.split(/^---$/m);

  if (docs[0]) {
    const headerErrors = detectErrorsInDocument(docs[0], 0);
    errors.push(...headerErrors);
  }

  if (docs[1]) {
    const headerLines = docs[0] ? docs[0].split('\n').length : 0;
    const lineOffset = headerLines + 1;

    const commandsErrors = detectErrorsInDocument(docs[1], lineOffset);
    errors.push(...commandsErrors);
  }

  return errors;
}

module.exports = {
  detectMultipleParsingErrors,
  getErrorLocation
};
