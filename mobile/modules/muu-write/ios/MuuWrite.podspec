Pod::Spec.new do |s|
  s.name           = 'MuuWrite'
  s.version        = '0.1.0'
  s.summary        = "Muu's field for writing, the system's pickers, uploads and sealed drafts"
  s.description    = s.summary
  s.license        = 'AGPL-3.0-or-later'
  s.author         = 'Muu contributors'
  s.homepage       = 'https://github.com/GrupoNU/muu'
  s.platforms      = { :ios => '16.7' }
  s.source         = { git: 'https://github.com/GrupoNU/muu.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'MuuDevice'

  # share/ is the share sheet's, that is another program (tools/withExtensions.js).
  s.source_files = '*.swift', 'door/**/*.swift', 'writing/**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
