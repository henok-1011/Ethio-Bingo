// A Telebirr receipt page with the same structure as the real one
// (transactioninfo.ethiotelecom.et/receipt/...), filled with made-up data.
// It keeps the real page's quirks: nested tables, a commented-out row, an
// empty <tr> and an unclosed <td> on the status label.

/** "DD-MM-YYYY HH:mm:ss" in Addis Ababa time (UTC+3), as Telebirr prints it. */
export function eatStamp(date = new Date()) {
  const d = new Date(date.getTime() + 3 * 3_600_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}-${p(d.getUTCMonth() + 1)}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function telebirrReceiptHtml({
  invoiceNo = 'CHQ0FJ403O',
  paidAt = eatStamp(),
  settled = '150',
  total = '152',
  status = 'Completed',
  payerName = 'Test Payer Person',
  payerPhone = '2519****1234',
  receiverName = 'Leul Test Receiver',
  receiverAccount = '2519****9537',
} = {}) {
  return `<!DOCTYPE html><html><head><title>telebirr receipt</title></head><body>
  <table><tr><td>
    <table class="auto-style1">
      <tr><td style="width: 390px;">
          የከፋይ ስም/Payer Name
        </td><td style="text-align: left"> ${payerName}</td></tr>
      <tr><td>የከፋይ ቴሌብር ቁ./Payer telebirr no.</td><td> ${payerPhone}</td></tr>
      <tr><td>የከፋይ አካውንት አይነት/Payer account type</td><td> Individual Customer</td></tr>
      <tr><td>የከፋይ ቲን ቁ./ Payer TIN No</td><td> </td></tr>
      <tr><td>የገንዘብ ተቀባይ ስም/Credited Party name</td><td> ${receiverName} </td></tr>
      <tr><td>የገንዘብ ተቀባይ ቴሌብር ቁ./Credited party account no</td><td> ${receiverAccount}</td></tr>
      <tr>
      <tr>
        <td style="text-align: left; width: 300px;">
          የክፍያው ሁኔታ/transaction status
        <td style="text-align: left">${status}</td>
      </tr>
    </table>
  </td></tr>
  <tr><td>
    <table>
      <tr><td colspan="3">የክፍያ ዝርዝር/ Invoice details</td></tr>
      <tr>
        <td class="receipttableTd receipttableTd2">
          የክፍያ ቁጥር/Invoice No.
        </td>
        <td class="receipttableTd">የክፍያ ቀን/Payment date</td>
        <td class="receipttableTd">የተከፈለው መጠን/Settled Amount</td>
      </tr>
      <tr>
        <td class="receipttableTd receipttableTd2"> ${invoiceNo}</td>
        <td class="receipttableTd"> ${paidAt}</td>
        <td class="receipttableTd"> ${settled} Birr</td>
      </tr>
      <!-- <tr><td>&nbsp;</td><td>የኤክሳይዝ ታክስ/Excise Tax (5%)</td><td>0.0 Birr</td></tr> -->
      <tr><td>&nbsp;</td><td class="receipttableTd1">ቅናሽ/Discount Amount &nbsp;&nbsp;</td><td>0.0 Birr</td></tr>
      <tr><td colspan="2" class="receipttableTd1">የአገልግሎት ክፍያ/Service fee &nbsp;&nbsp;</td><td> 1.74 Birr</td></tr>
      <tr><td>&nbsp;</td><td class="receipttableTd1">የአገልግሎት ክፍያ ተ.እ.ታ/Service fee VAT &nbsp;&nbsp;</td><td> 0.26 Birr</td></tr>
      <tr><td colspan="2">ጠቅላላ የተከፈለ/Total Paid Amount &nbsp;&nbsp;</td><td> ${total} Birr</td></tr>
    </table>
  </td></tr></table>
  </body></html>`;
}
