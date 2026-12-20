// Fixed parts of the Orbita fingerprint config used by orbita-mode.js.
// Both lists are the values SSMATool writes for its own Orbita 146 profiles on a Windows / NVIDIA machine.

// Windows fonts every profile reports. orbita-mode.js adds a few optional ones per profile.
export const BASE_FONTS = Object.freeze([
    'Arial', 'Arial Black', 'Bahnschrift', 'Bahnschrift Light', 'Calibri', 'Calibri Light', 'Cambria',
    'Cambria Math', 'Candara', 'Cascadia Code', 'Cascadia Mono', 'Comic Sans MS', 'Consolas', 'Constantia',
    'Corbel', 'Courier New', 'Ebrima', 'Franklin Gothic Medium', 'Gabriola', 'Gadugi', 'Georgia', 'Impact',
    'Ink Free', 'Javanese Text', 'Leelawadee UI', 'Lucida Console', 'Lucida Sans Unicode', 'MS Gothic', 'MV Boli',
    'Malgun Gothic', 'Marlett', 'Microsoft Himalaya', 'Microsoft JhengHei', 'Microsoft New Tai Lue',
    'Microsoft PhagsPa', 'Microsoft Sans Serif', 'Microsoft Tai Le', 'Microsoft YaHei', 'Microsoft Yi Baiti',
    'MingLiU-ExtB', 'Mongolian Baiti', 'Myanmar Text', 'Nirmala Text', 'Nirmala UI', 'Palatino Linotype',
    'Segoe MDL2 Assets', 'Segoe Print', 'Segoe Script', 'Segoe UI', 'Segoe UI Emoji', 'Segoe UI Historic',
    'Segoe UI Light', 'Segoe UI Symbol', 'SimSun', 'Sitka Banner', 'Sitka Display', 'Sitka Heading', 'Sitka Small',
    'Sitka Subheading', 'Sitka Text', 'Sylfaen', 'Symbol', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana',
    'Webdings', 'Wingdings', 'Yu Gothic', 'Yu Gothic UI',
]);

// WebGL2 functions reported as supported (webglParams.supportedFunctions).
export const WEBGL_FUNCTIONS = Object.freeze([
    'beginQuery', 'beginTransformFeedback', 'bindBufferBase', 'bindBufferRange', 'bindSampler',
    'bindTransformFeedback', 'bindVertexArray', 'blitFramebuffer', 'clearBufferfi', 'clearBufferfv',
    'clearBufferiv', 'clearBufferuiv', 'clientWaitSync', 'compressedTexImage3D', 'compressedTexSubImage3D',
    'copyBufferSubData', 'copyTexSubImage3D', 'createQuery', 'createSampler', 'createTransformFeedback',
    'createVertexArray', 'deleteQuery', 'deleteSampler', 'deleteSync', 'deleteTransformFeedback',
    'deleteVertexArray', 'drawArraysInstanced', 'drawBuffers', 'drawElementsInstanced', 'drawRangeElements',
    'endQuery', 'endTransformFeedback', 'fenceSync', 'framebufferTextureLayer', 'getActiveUniformBlockName',
    'getActiveUniformBlockParameter', 'getActiveUniforms', 'getBufferSubData', 'getFragDataLocation',
    'getIndexedParameter', 'getInternalformatParameter', 'getQuery', 'getQueryParameter', 'getSamplerParameter',
    'getSyncParameter', 'getTransformFeedbackVarying', 'getUniformBlockIndex', 'getUniformIndices',
    'invalidateFramebuffer', 'invalidateSubFramebuffer', 'isQuery', 'isSampler', 'isSync', 'isTransformFeedback',
    'isVertexArray', 'pauseTransformFeedback', 'readBuffer', 'renderbufferStorageMultisample',
    'resumeTransformFeedback', 'samplerParameterf', 'samplerParameteri', 'texImage3D', 'texStorage2D',
    'texStorage3D', 'texSubImage3D', 'transformFeedbackVaryings', 'uniform1ui', 'uniform1uiv', 'uniform2ui',
    'uniform2uiv', 'uniform3ui', 'uniform3uiv', 'uniform4ui', 'uniform4uiv', 'uniformBlockBinding',
    'uniformMatrix2x3fv', 'uniformMatrix2x4fv', 'uniformMatrix3x2fv', 'uniformMatrix3x4fv', 'uniformMatrix4x2fv',
    'uniformMatrix4x3fv', 'vertexAttribDivisor', 'vertexAttribI4i', 'vertexAttribI4iv', 'vertexAttribI4ui',
    'vertexAttribI4uiv', 'vertexAttribIPointer', 'waitSync',
]);
