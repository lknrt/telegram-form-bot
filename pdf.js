const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');

function generatePDF(userId, answers) {
  return new Promise((resolve) => {
    const doc = new PDFDocument();
    const fileName = `form_${userId}_${Date.now()}.pdf`;
    const filePath = path.join(__dirname, 'data', fileName);

    if (!fs.existsSync('data')) fs.mkdirSync('data');

    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    doc.fontSize(18).text('Анкета пользователя', { align: 'center' });
    doc.moveDown();

    Object.entries(answers).forEach(([key, val]) => {
      const value = Array.isArray(val) ? val.join(', ') : val;
      doc.fontSize(12).text(`${key}:`, { continued: true }).font('Helvetica-Bold').text(` ${value}`);
    });

    doc.end();

    stream.on('finish', () => resolve(filePath));
  });
}

module.exports = generatePDF;
