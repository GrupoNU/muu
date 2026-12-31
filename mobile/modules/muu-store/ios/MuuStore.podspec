Pod::Spec.new do |s|
  s.name           = 'MuuStore'
  s.version        = '0.1.0'
  s.summary        = 'The folders and the keys of the mail that Muu keeps on the phone'
  s.description    = s.summary
  s.license        = 'AGPL-3.0-or-later'
  s.author         = 'Muu contributors'
  s.homepage       = 'https://github.com/GrupoNU/muu'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: 'https://github.com/GrupoNU/muu.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'MuuDevice'

  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
