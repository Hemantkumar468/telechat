const { v2: cloudinary } = require('cloudinary');

const getCloudinaryCredentials = () => ({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const isCloudinaryConfigured = () => {
  const { cloud_name, api_key, api_secret } = getCloudinaryCredentials();
  return Boolean(cloud_name && api_key && api_secret);
};

/**
 * Configures Cloudinary SDK from server-side .env variables.
 * Keeps CLOUDINARY_API_SECRET strictly on the backend.
 */
const configureCloudinary = () => {
  const creds = getCloudinaryCredentials();
  cloudinary.config({
    cloud_name: creds.cloud_name,
    api_key: creds.api_key,
    api_secret: creds.api_secret,
    secure: true,
  });
};

/**
 * Uploads an in-memory file Buffer to Cloudinary using a signed upload stream.
 */
const uploadBufferToCloudinary = (buffer, options = {}) =>
  new Promise((resolve, reject) => {
    configureCloudinary();

    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: 'telechat_media',
        ...options,
      },
      (error, result) => {
        if (error) {
          return reject(error);
        }
        return resolve(result);
      }
    );

    uploadStream.end(buffer);
  });

module.exports = {
  cloudinary,
  isCloudinaryConfigured,
  uploadBufferToCloudinary,
};
