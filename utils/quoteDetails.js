// Structured fields for the two-path (residential / commercial) quote form.
// Requests without a customerType keep the original five-field behaviour.
const FREQUENCIES = ['One-time', 'Daily', 'Weekly', 'Bi-weekly', 'Monthly', 'Not sure yet'];
const PROPERTY_TYPES = ['House', 'Townhouse', 'Apartment / Condo', 'Other'];
const FACILITY_TYPES = [
  'Office',
  'Government Building',
  'Non-Profit Organization',
  'Warehouse',
  'Apartment Building',
  'Supportive Housing',
  'Other',
];
const BEDROOMS = ['Studio', '1', '2', '3', '4', '5+'];
const BATHROOMS = ['1', '2', '3', '4+'];
const POSTAL_RE = /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\d[ABCEGHJ-NPRSTV-Z]\d$/;

// Leaves room for the generated summary: the CRM rejects edits to a lead whose
// message is longer than 2000 characters.
const DETAILS_MAX_LENGTH = 1500;

function readQuoteDetails(errors, body, readText, message) {
  const customerType = readText(errors, body, 'customerType', 'Customer type');
  if (errors.customerType || !customerType) return null;
  if (customerType !== 'residential' && customerType !== 'commercial') {
    errors.customerType = 'Choose residential or commercial.';
    return null;
  }

  const text = (key, label) => readText(errors, body, key, label);
  const choice = (key, label, options) => {
    const value = text(key, label);
    if (!errors[key] && !options.includes(value)) errors[key] = `Select a ${label.toLowerCase()}.`;
    return value;
  };

  const details = { customerType };
  if (customerType === 'commercial') {
    details.companyName = text('companyName', 'Company or organization name').replace(/\s+/g, ' ');
    if (!errors.companyName && details.companyName.length < 2) {
      errors.companyName = 'Company or organization name is required.';
    }
    details.facilityType = choice('facilityType', 'Facility type', FACILITY_TYPES);
  } else {
    details.propertyType = choice('propertyType', 'Property type', PROPERTY_TYPES);
    details.bedrooms = choice('bedrooms', 'Number of bedrooms', BEDROOMS);
    details.bathrooms = choice('bathrooms', 'Number of bathrooms', BATHROOMS);
  }

  const postal = text('postalCode', 'Postal code').toUpperCase().replace(/[\s-]/g, '');
  if (!errors.postalCode && !POSTAL_RE.test(postal)) {
    errors.postalCode = 'Enter a valid postal code, such as K1A 0B1.';
  }
  details.postalCode = `${postal.slice(0, 3)} ${postal.slice(3)}`;

  const size = text('squareFootage', 'Square footage').replace(/[\s,]/g, '');
  if (!errors.squareFootage && size && !/^[1-9]\d{1,6}$/.test(size)) {
    errors.squareFootage = 'Square footage must be a whole number.';
  }
  details.squareFootage = size;
  details.frequency = choice('frequency', 'Cleaning frequency', FREQUENCIES);

  if (!errors.message && message.length > DETAILS_MAX_LENGTH) {
    errors.message = `Message is too long (max ${DETAILS_MAX_LENGTH} characters).`;
  }
  return details;
}

// Puts the answers into the one text field that the CRM, quote conversion and
// notification email already show, so none of them need to change.
function describeQuote(details, message) {
  const commercial = details.customerType === 'commercial';
  const parts = commercial
    ? ['Commercial enquiry', `Company: ${details.companyName}`, `Facility: ${details.facilityType}`]
    : [
        'Residential enquiry',
        `Property: ${details.propertyType}`,
        `Bedrooms: ${details.bedrooms}`,
        `Bathrooms: ${details.bathrooms}`,
      ];
  parts.push(`Postal code: ${details.postalCode}`);
  if (details.squareFootage) parts.push(`Approx. size: ${details.squareFootage} sq ft`);
  parts.push(`Frequency: ${details.frequency}`);
  return parts.join(' · ') + (message ? `\n\nDetails: ${message}` : '');
}

module.exports = { readQuoteDetails, describeQuote, FACILITY_TYPES };
